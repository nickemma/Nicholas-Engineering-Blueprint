# 03 Take payment with a saga

> Reservation engine capstone · Week 2 · Builds on: lesson 02

## The problem

A hold isn't a sale. Storage 06's order flow went offer, hold, ticket, and "ticket" simply happened: nothing checked that anyone had paid. In a real booking system the step between hold and ticket is a call to a payment provider, a different company's system on the other side of a network, and it breaks every rule lesson 01 set:

- **It's a side effect.** Applying an entry runs on all three peers, and again on any peer that replays its log after a restart. A charge made inside apply is made three times, then again.
- **It's slow and unreliable.** The provider can take seconds, decline, or take the money and lose the reply. Apply holds the machine's lock; waiting on a network inside it stops every booking.
- **It can outlive the hold.** A hold lasts 15 minutes. If the provider answers after that, the seats may be someone else's, and the passenger has paid for nothing.

## The mental model

**The log records intent and outcome. The call happens in between, outside the log, made by one peer.** When a client asks to pay, the entry doesn't charge anything; it writes a *pending payment* into the replicated state: the amount and an **idempotency key**, `o5-pay`. That record is an **outbox**: a list of work owed to the outside world, which survives crashes because it's in the log.

The leader runs a **driver** beside the state machine. It reads the outbox, calls the provider with the key, and proposes the answer as a new entry: `payment_result`. Every peer applies the result the same way. The key makes the call safe to repeat. The provider answers a second call with the same key with the first call's outcome, without charging again. So the driver can retry after a timeout, and a new leader can retry what the old one started.

This is a **saga**: a long-running transaction made of local steps, where each step that can't be undone has a **compensating** step that reverses its effect. Here the money can be taken after the holds have expired. The compensation is a refund, and it goes through the same outbox.

| Ending | What happened | Order | Payment |
|---|---|---|---|
| **Paid** | Captured while the holds were alive | ticketed | captured |
| **Declined** | The provider refused | cancelled, seats back | declined |
| **Too late** | Captured after the holds expired: ticketing fails | expired | refunding, then refunded |
| **Lost reply** | Captured, but the answer never arrived; the retry gets the same answer | ticketed | captured |
| **Leader killed** | The old leader called; the new one calls again with the same key | ticketed | captured |

One more thing has to leave apply: expiry. Holds expire when a later request comes along and the machine's clock passes their deadline. With payments taking seconds, an order can sit past its deadline with nothing to expire it. So the driver also proposes a **tick** when a hold is due: an entry that carries the leader's time and expires whatever is past it.

## The pattern

**Transactional outbox plus idempotent consumer, run by the leader.** State changes and the record of work owed commit together, in one entry. A single worker, the leader, performs the work and reports back through the same log. Retries are safe because the receiving side deduplicates by key, and our own side applies only the first result for a payment.

## Build it

### Step 1: Let the order service list and expire held orders

The tick needs two things the order service doesn't have: the orders still held, in a fixed order so every peer walks them the same way, and a way to expire one whose deadline has passed and give its seats back.

<details>
<summary>Implementation</summary>

In `internal/orders/service.go`:

<!-- edit: internal/orders/service.go -->
~~~go
	"fmt"
	"sync"
~~~

Replace it with:

~~~go
	"fmt"
	"slices"
	"strings"
	"sync"
~~~

<!-- edit: internal/orders/service.go -->
~~~go
		s.apply(inv.Command{Op: "release", Hold: h})
	}
}
~~~

Replace it with:

~~~go
		s.apply(inv.Command{Op: "release", Hold: h})
	}
}

// HeldOrders lists the orders still held, in ID order, so every replica
// walks them the same way.
func (s *Service) HeldOrders() []Order {
	s.mu.Lock()
	defer s.mu.Unlock()
	var held []Order
	for _, o := range s.orders {
		if o.State == Held {
			held = append(held, *o)
		}
	}
	slices.SortFunc(held, func(a, b Order) int { return strings.Compare(a.ID, b.ID) })
	return held
}

// ExpireIfDue expires a held order whose deadline has passed at now, and
// gives its seats back. The inventory expired the holds already; releasing
// them again changes nothing there.
func (s *Service) ExpireIfDue(id string, now int64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	o, ok := s.orders[id]
	if !ok || o.State != Held || now < o.Deadline {
		return false
	}
	s.releaseAll(o.Holds)
	o.Holds = nil
	s.move(o, Expire)
	return true
}
~~~

</details>

### Step 2: Add payments to the state machine

A `Payment` holds the order, the key, the amount in cents, and a status: `pending`, `captured`, `declined`, `refunding` or `refunded`. Fares are per seat per flight, by class. Four new kinds of request:

- `pay`, from a client: the order must be held and have no payment yet. It creates the pending record and charges nothing.
- `payment_result`, from the driver: only a pending payment moves. `captured` tickets the order; if ticketing fails because the holds expired, the payment becomes `refunding`. `declined` cancels the order. A second result for the same payment changes nothing.
- `refund_result`, from the driver: `refunding` becomes `refunded`.
- `tick`, from the driver: expire every held order past its deadline.

`Work(now)` tells the driver what it owes: pending charges, refunds, and whether a tick is due. It sorts both lists, because it reads a map.

The payments go in the checkpoint and the digest, like everything else in the machine.

<details>
<summary>Implementation</summary>

Create `internal/resv/payments.go`:

<!-- file: internal/resv/payments.go -->
~~~go
package resv

import (
	"fmt"
	"slices"
	"strings"
)

// Payment is the saga's record of one order's money, replicated like
// everything else. The provider is called outside the log, by the leader;
// only the outcome comes back in, as an entry.
type Payment struct {
	Order  string `json:"order"`
	Key    string `json:"key"`    // the provider's idempotency key
	Amount int64  `json:"amount"` // cents
	Status string `json:"status"` // pending, captured, declined, refunding, refunded
}

// fares are per seat per flight, in cents, by class.
var fares = map[string]int64{"Y": 90_000, "M": 60_000, "B": 40_000, "Q": 25_000}

// pay records that the client wants to pay for a held order. Nothing is
// charged here: apply runs on every peer, and only one may call the
// provider. The pending record is the outbox the leader works from.
func (m *Machine) pay(orderID string) (string, error) {
	o, ok := m.svc.Lookup(orderID)
	switch {
	case !ok:
		return orderID, fmt.Errorf("no order %s", orderID)
	case o.State != "held":
		return orderID, fmt.Errorf("order %s is %s, not held", orderID, o.State)
	case m.payments[orderID] != nil:
		return orderID, fmt.Errorf("order %s already has a payment", orderID)
	}
	var amount int64
	for _, seg := range o.Segments {
		amount += fares[seg.Class] * int64(o.Pax)
	}
	m.payments[orderID] = &Payment{Order: orderID, Key: orderID + "-pay", Amount: amount, Status: "pending"}
	return orderID, nil
}

// paymentResult applies what the provider said. It's safe to apply twice:
// only a pending payment moves.
func (m *Machine) paymentResult(requestID, orderID, outcome string) error {
	p := m.payments[orderID]
	if p == nil || p.Status != "pending" {
		return nil
	}
	switch outcome {
	case "captured":
		// The money is taken. If the holds died while the provider was
		// thinking, ticketing fails, and the money has to go back.
		if err := m.svc.Ticket(requestID, orderID); err != nil {
			p.Status = "refunding"
			return err
		}
		p.Status = "captured"
	case "declined":
		p.Status = "declined"
		return m.svc.Cancel(requestID, orderID)
	default:
		return fmt.Errorf("unknown payment outcome %q", outcome)
	}
	return nil
}

func (m *Machine) refundResult(orderID string) error {
	if p := m.payments[orderID]; p != nil && p.Status == "refunding" {
		p.Status = "refunded"
	}
	return nil
}

// tick expires every held order whose deadline has passed. It's the only
// way an unpaid hold dies when no other request comes along.
func (m *Machine) tick() {
	for _, o := range m.svc.HeldOrders() {
		m.svc.ExpireIfDue(o.ID, m.now)
	}
}

// Work is what the leader still owes the outside world: charges with no
// answer yet, refunds not yet made, and whether a hold is past its deadline
// at now, so a tick is needed.
func (m *Machine) Work(now int64) (charges, refunds []Payment, due bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, p := range m.payments {
		switch p.Status {
		case "pending":
			charges = append(charges, *p)
		case "refunding":
			refunds = append(refunds, *p)
		}
	}
	byOrder := func(a, b Payment) int { return strings.Compare(a.Order, b.Order) }
	slices.SortFunc(charges, byOrder)
	slices.SortFunc(refunds, byOrder)
	for _, o := range m.svc.HeldOrders() {
		if now >= o.Deadline {
			due = true
			break
		}
	}
	return charges, refunds, due
}

// Payments copies every payment record, for checks.
func (m *Machine) Payments() map[string]Payment {
	m.mu.RLock()
	defer m.mu.RUnlock()
	out := map[string]Payment{}
	for id, p := range m.payments {
		out[id] = *p
	}
	return out
}

// Payment returns one order's payment record, if it has one.
func (m *Machine) Payment(order string) (Payment, bool) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if p := m.payments[order]; p != nil {
		return *p, true
	}
	return Payment{}, false
}
~~~

In `internal/resv/machine.go`:

<!-- edit: internal/resv/machine.go -->
~~~go
	Lower     [3]uint32 `json:"lower,omitempty"`
}
~~~

Replace it with:

~~~go
	Lower     [3]uint32 `json:"lower,omitempty"`
	// payment_result only: what the provider said
	Outcome string `json:"outcome,omitempty"`
}
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
	svc      *orders.Service
	receipts map[string]receipt // request ID -> how it went
	applied  int                // the last log index applied
}
~~~

Replace it with:

~~~go
	svc      *orders.Service
	receipts map[string]receipt  // request ID -> how it went
	payments map[string]*Payment // order ID -> its payment
	applied  int                 // the last log index applied
}
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
func New(child *inv.Client, ttl int64) *Machine {
	m := &Machine{child: child, receipts: map[string]receipt{}}
	m.svc = orders.NewService(child, func() int64 { return m.now }, ttl)
~~~

Replace it with:

~~~go
func New(child *inv.Client, ttl int64) *Machine {
	m := &Machine{child: child, receipts: map[string]receipt{}, payments: map[string]*Payment{}}
	m.svc = orders.NewService(child, func() int64 { return m.now }, ttl)
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
		err = m.svc.Cancel(r.ID, r.Order)
	default:
~~~

Replace it with:

~~~go
		err = m.svc.Cancel(r.ID, r.Order)
	// The saga. Clients send "pay"; the other three come only from the
	// leader's payment driver.
	case "pay":
		id, err = m.pay(r.Order)
	case "payment_result":
		err = m.paymentResult(r.ID, r.Order, r.Outcome)
	case "refund_result":
		err = m.refundResult(r.Order)
	case "tick":
		m.tick()
	default:
~~~

<!-- edit: internal/resv/machine.go -->
~~~go
	}
	data, err := json.Marshal(image{Now: m.now, Receipts: m.receipts, Orders: m.svc.Image()})
	if err != nil {
~~~

Replace it with:

~~~go
	}
	data, err := json.Marshal(image{Now: m.now, Receipts: m.receipts, Payments: m.payments, Orders: m.svc.Image()})
	if err != nil {
~~~

In `internal/resv/checkpoint.go`:

<!-- edit: internal/resv/checkpoint.go -->
~~~go
	Receipts map[string]receipt
	Orders   orders.Image
~~~

Replace it with:

~~~go
	Receipts map[string]receipt
	Payments map[string]*Payment
	Orders   orders.Image
~~~

<!-- edit: internal/resv/checkpoint.go -->
~~~go
	}
	data, err := json.Marshal(image{Now: m.now, Applied: m.applied, Receipts: m.receipts, Orders: m.svc.Image()})
	if err != nil {
~~~

Replace it with:

~~~go
	}
	data, err := json.Marshal(image{Now: m.now, Applied: m.applied, Receipts: m.receipts, Payments: m.payments, Orders: m.svc.Image()})
	if err != nil {
~~~

<!-- edit: internal/resv/checkpoint.go -->
~~~go
	m.svc.Load(img.Orders)
	m.now, m.applied, m.receipts = img.Now, img.Applied, img.Receipts
	if m.receipts == nil {
		m.receipts = map[string]receipt{}
	}
~~~

Replace it with:

~~~go
	m.svc.Load(img.Orders)
	m.now, m.applied, m.receipts, m.payments = img.Now, img.Applied, img.Receipts, img.Payments
	if m.receipts == nil {
		m.receipts = map[string]receipt{}
	}
	if m.payments == nil {
		m.payments = map[string]*Payment{}
	}
~~~

</details>

### Step 3: Test every ending on one machine

Before any network, drive the machine through the endings by hand. Three orders pay. One is captured, one declined, and a late duplicate result arrives for the first. Then the clock moves past the third order's deadline, a tick expires it, its capture arrives too late, and a refund follows. Only the paid order's two seats should be gone.

<details>
<summary>Implementation</summary>

Create `internal/resv/payments_test.go`:

<!-- file: internal/resv/payments_test.go -->
~~~go
package resv

import (
	"testing"

	"switchyard/metad/internal/orders"
)

func TestSagaEndings(t *testing.T) {
	m := machine(t) // holds last 15 minutes
	index := 0
	at := int64(1_000_000)
	apply := func(r Request) Reply {
		t.Helper()
		index++
		reply, err := m.Apply(index, at, r)
		if err != nil {
			t.Fatal(err)
		}
		return reply
	}
	apply(Request{Kind: "add_leg", ID: "leg", Leg: "LOS-LHR", Seats: 10, Lower: [3]uint32{10, 10, 10}})
	book := func(name string) string {
		o := apply(Request{Kind: "offer", ID: name + "-offer", Segments: []orders.Segment{{Leg: "LOS-LHR", Class: "M"}}, Pax: 2})
		apply(Request{Kind: "hold", ID: name + "-hold", Order: o.Order.ID})
		apply(Request{Kind: "pay", ID: name + "-pay", Order: o.Order.ID})
		return o.Order.ID
	}
	paid, declined, late := book("paid"), book("declined"), book("late")
	charges, _, _ := m.Work(at)
	t.Logf("pending charges: %d, first %+v", len(charges), charges[0])

	apply(Request{Kind: "payment_result", ID: "r1", Order: paid, Outcome: "captured"})
	apply(Request{Kind: "payment_result", ID: "r2", Order: declined, Outcome: "declined"})
	again := apply(Request{Kind: "payment_result", ID: "r3", Order: paid, Outcome: "declined"}) // late duplicate

	at += 15*60*1000 + 1 // the third order's provider is slow; its holds run out
	if _, _, due := m.Work(at); !due {
		t.Fatal("a hold past its deadline should make a tick due")
	}
	apply(Request{Kind: "tick", ID: "tick-1"})
	capturedLate := apply(Request{Kind: "payment_result", ID: "r4", Order: late, Outcome: "captured"})
	_, refunds, _ := m.Work(at)
	apply(Request{Kind: "refund_result", ID: "r5", Order: late})

	pays := m.Payments()
	for _, id := range []string{paid, declined, late} {
		o, _, _ := m.Get(id)
		t.Logf("%s: order %-9s payment %s", id, o.State, pays[id].Status)
	}
	t.Logf("captured after expiry: %q; refunds owed then: %d", capturedLate.Error, len(refunds))
	avail, _ := m.child.Avail("LOS-LHR")
	t.Logf("LOS-LHR available %v", avail)
	switch {
	case again.Order.State != "ticketed" || pays[paid].Status != "captured":
		t.Fatal("a duplicate result changed a settled payment")
	case pays[declined].Status != "declined" || pays[late].Status != "refunded" || len(refunds) != 1:
		t.Fatal("wrong saga ending")
	case avail[1] != 8:
		t.Fatalf("only the paid order's 2 seats should be gone, got %v", avail)
	}
}
~~~

</details>

~~~bash
INV_BIN=$PWD/inventory/target/debug/inv go test -race -count=1 -run TestSagaEndings -v ./internal/resv
~~~

<!-- run: INV_BIN=$PWD/inventory/target/debug/inv go test -race -count=1 -run TestSagaEndings ./internal/resv -->

~~~text
=== RUN   TestSagaEndings
    payments_test.go:31: pending charges: 3, first {Order:o1 Key:o1-pay Amount:120000 Status:pending}
    payments_test.go:49: o1: order ticketed  payment captured
    payments_test.go:49: o2: order cancelled payment declined
    payments_test.go:49: o3: order expired   payment refunded
    payments_test.go:51: captured after expiry: "ticket is not allowed when the order is expired"; refunds owed then: 1
    payments_test.go:53: LOS-LHR available [8 8 8 8]
--- PASS: TestSagaEndings (…)
PASS
ok  	switchyard/metad/internal/resv
~~~

The duplicate `declined` result for o1 did nothing: o1 is still ticketed and captured. o3's capture came back with an error from ticketing, and that error is what turned it into a refund.

### Step 4: Keep clients out of the driver's requests

`payment_result` is the most dangerous request in the system: whoever can send one can mark their own order paid. Only the driver may propose it, along with `refund_result` and `tick`. `validRequest` already refuses kinds it doesn't list, so those three are refused at `POST /res` as long as nobody adds them. It must also refuse an `Outcome` on any request, so a client can't attach one to `pay`.

The driver can't go through `POST /res`, then. Split `reserve` in two: `submit` proposes a request and waits for its outcome, and `reserve` validates, then calls it. The driver calls `submit` directly. `GET /orders/{id}` now shows the order's payment too.

<details>
<summary>Implementation</summary>

In `internal/metad/res_api.go`:

<!-- edit: internal/metad/res_api.go -->
~~~go
func (r *Runtime) validRequest(req resv.Request) bool {
	if !requestID.MatchString(req.ID) {
		return false
~~~

Replace it with:

~~~go
func (r *Runtime) validRequest(req resv.Request) bool {
	if !requestID.MatchString(req.ID) || req.Outcome != "" {
		return false
~~~

<!-- edit: internal/metad/res_api.go -->
~~~go
		return req.Leg == "" && req.Seats == 0
	case "hold", "ticket", "check_in", "board", "cancel":
		return requestID.MatchString(req.Order) && req.Segments == nil && req.Pax == 0 && req.Leg == ""
	}
	return false
}

// reserve proposes one request and answers after it's committed and applied.
func (r *Runtime) reserve(w http.ResponseWriter, req *http.Request) {
~~~

Replace it with:

~~~go
		return req.Leg == "" && req.Seats == 0
	case "hold", "ticket", "check_in", "board", "cancel", "pay":
		return requestID.MatchString(req.Order) && req.Segments == nil && req.Pax == 0 && req.Leg == ""
	}
	// payment_result, refund_result and tick come only from the leader's
	// payment driver. A client that could send them could mark its own
	// order paid.
	return false
}

// reserve proposes one client request and answers once it's committed and
// applied here.
func (r *Runtime) reserve(w http.ResponseWriter, req *http.Request) {
~~~

<!-- edit: internal/metad/res_api.go -->
~~~go
	}
	value, _ := json.Marshal(body)
	ctx, cancel := context.WithTimeout(req.Context(), 900*time.Millisecond)
	defer cancel()
	p := proposal{ctx: ctx, command: raft.Command{Op: "res", Value: string(value)}, reply: make(chan outcome, 1)}
~~~

Replace it with:

~~~go
	}
	ctx, cancel := context.WithTimeout(req.Context(), 900*time.Millisecond)
	defer cancel()
	result, code := r.submit(ctx, body)
	switch code {
	case http.StatusOK:
		reply(w, code, result.result.Res)
	case http.StatusGatewayTimeout:
		// Maybe committed, maybe not. Retry with the same ID to find out.
		w.WriteHeader(code)
	default:
		reply(w, code, map[string]int{"leader": result.leader})
	}
}

// submit proposes a request through Raft and waits for its outcome. The
// client API and the payment driver both use it.
func (r *Runtime) submit(ctx context.Context, body resv.Request) (outcome, int) {
	value, _ := json.Marshal(body)
	p := proposal{ctx: ctx, command: raft.Command{Op: "res", Value: string(value)}, reply: make(chan outcome, 1)}
~~~

<!-- edit: internal/metad/res_api.go -->
~~~go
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
~~~

Replace it with:

~~~go
	case <-ctx.Done():
		return outcome{}, http.StatusGatewayTimeout
	}
	select {
	case result := <-p.reply:
		return result, result.code
	case <-ctx.Done():
		return outcome{}, http.StatusGatewayTimeout
	}
~~~

<!-- edit: internal/metad/res_api.go -->
~~~go
	}
	reply(w, http.StatusOK, map[string]any{"applied": applied, "order": o})
}
~~~

Replace it with:

~~~go
	}
	body := map[string]any{"applied": applied, "order": o}
	if p, ok := r.res.Payment(o.ID); ok {
		body["payment"] = p
	}
	reply(w, http.StatusOK, body)
}
~~~

Create `internal/metad/res_api_test.go`:

<!-- file: internal/metad/res_api_test.go -->
~~~go
package metad

import (
	"testing"

	"switchyard/metad/internal/orders"
	"switchyard/metad/internal/resv"
)

// Clients may ask to pay. Only the leader's driver may say how it went.
func TestClientsCannotSettlePayments(t *testing.T) {
	r := &Runtime{}
	cases := []struct {
		req  resv.Request
		want bool
	}{
		{resv.Request{Kind: "pay", ID: "p1", Order: "o1"}, true},
		{resv.Request{Kind: "offer", ID: "p2", Pax: 1, Segments: []orders.Segment{{Leg: "F0001", Class: "Y"}}}, true},
		{resv.Request{Kind: "payment_result", ID: "p3", Order: "o1", Outcome: "captured"}, false},
		{resv.Request{Kind: "refund_result", ID: "p4", Order: "o1"}, false},
		{resv.Request{Kind: "tick", ID: "p5"}, false},
		{resv.Request{Kind: "pay", ID: "p6", Order: "o1", Outcome: "captured"}, false},
	}
	for _, c := range cases {
		if got := r.validRequest(c.req); got != c.want {
			t.Errorf("%s %q: accepted %v, want %v", c.req.Kind, c.req.Outcome, got, c.want)
		}
	}
}
~~~

</details>

~~~bash
go test -race -count=1 -run TestClientsCannotSettlePayments -v ./internal/metad
~~~

<!-- run: go test -race -count=1 -run TestClientsCannotSettlePayments ./internal/metad -->

~~~text
=== RUN   TestClientsCannotSettlePayments
--- PASS: TestClientsCannotSettlePayments (…)
PASS
ok  	switchyard/metad/internal/metad
~~~

Remove `|| req.Outcome != ""` from `validRequest` and run it again:

~~~text
=== RUN   TestClientsCannotSettlePayments
    res_api_test.go:26: pay "captured": accepted true, want false
--- FAIL: TestClientsCannotSettlePayments (…)
FAIL
FAIL	switchyard/metad/internal/metad
FAIL
~~~

A client could send `pay` with `"outcome": "captured"`. Today `pay` ignores the field, so nothing would happen. The next person to touch `pay` might not know that, and the test is what tells them. Put it back.

### Step 5: Write the payment driver

`drivePayments` runs on every peer, every 50 ms, and does nothing unless that peer is the leader. When it leads:

1. It asks the machine for its `Work` at the current time.
2. For each pending charge, it calls the provider's `POST /charge` with the key and amount. If an answer comes back within 500 ms, it proposes `payment_result` with ID `KEY-result`. If not, it does nothing; the payment is still pending, so the next round calls again, with the same key.
3. For each refund owed, it calls `POST /refund` and proposes `refund_result`.
4. If a hold is due, it proposes a `tick` with an ID made from the time.

A `busy` set stops it starting a second call for a key while the first is still running. Each call sends an `X-Peer` header, so the lab's provider can record which peer called.

Nothing here needs to be exact. A deposed leader can believe it still leads for a moment and call the provider; the key makes that harmless. Two peers can both propose a result; the machine applies the first one and ignores the second. The result's request ID is fixed by the key, so its receipt catches a repeat too.

<details>
<summary>Implementation</summary>

Create `internal/metad/payments.go`:

<!-- file: internal/metad/payments.go -->
~~~go
package metad

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strconv"
	"sync"
	"time"

	"switchyard/metad/internal/raft"
	"switchyard/metad/internal/resv"
)

// EnablePayments makes this peer's leader call the provider at the Unix
// socket path.
func (r *Runtime) EnablePayments(path string) { r.payments = path }

// leading reports whether this peer is the leader right now, as far as it
// knows. A deposed leader can believe it for a while: the provider's
// idempotency key is what makes that harmless.
func (r *Runtime) leading(ctx context.Context) bool {
	answer := make(chan Status, 1)
	select {
	case r.status <- answer:
	case <-ctx.Done():
		return false
	}
	select {
	case s := <-answer:
		return s.Role == raft.Leader
	case <-ctx.Done():
		return false
	}
}

// drivePayments is the saga's only contact with the outside world. It runs
// on every peer and acts only while that peer leads: it charges pending
// payments, refunds captures that came too late, and proposes a tick when
// a hold is past its deadline. Each answer goes back in through the log.
func (r *Runtime) drivePayments(ctx context.Context) {
	client := &http.Client{Timeout: 500 * time.Millisecond, Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", r.payments)
		},
	}}
	var mu sync.Mutex
	busy := map[string]bool{} // calls and proposals still in flight
	start := func(key string, work func()) {
		mu.Lock()
		defer mu.Unlock()
		if busy[key] {
			return
		}
		busy[key] = true
		go func() {
			defer func() { mu.Lock(); delete(busy, key); mu.Unlock() }()
			work()
		}()
	}
	every := time.NewTicker(50 * time.Millisecond)
	defer every.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-every.C:
		}
		if !r.leading(ctx) {
			continue
		}
		now := time.Now().UnixMilli()
		charges, refunds, due := r.res.Work(now)
		if due {
			start("tick", func() {
				r.propose1(ctx, resv.Request{Kind: "tick", ID: "tick-" + strconv.FormatInt(now, 10)})
			})
		}
		for _, p := range charges {
			start(p.Key, func() {
				status, err := r.callProvider(client, "/charge", map[string]any{"key": p.Key, "amount": p.Amount})
				if err != nil {
					return // no answer: try again next round, with the same key
				}
				r.propose1(ctx, resv.Request{Kind: "payment_result", ID: p.Key + "-result", Order: p.Order, Outcome: status})
			})
		}
		for _, p := range refunds {
			start(p.Key+"-refund", func() {
				if _, err := r.callProvider(client, "/refund", map[string]any{"key": p.Key}); err != nil {
					return
				}
				r.propose1(ctx, resv.Request{Kind: "refund_result", ID: p.Key + "-refund", Order: p.Order})
			})
		}
	}
}

func (r *Runtime) propose1(ctx context.Context, req resv.Request) {
	ctx, cancel := context.WithTimeout(ctx, 900*time.Millisecond)
	defer cancel()
	r.submit(ctx, req)
}

func (r *Runtime) callProvider(client *http.Client, path string, body map[string]any) (string, error) {
	payload, _ := json.Marshal(body)
	req, err := http.NewRequest(http.MethodPost, "http://provider"+path, bytes.NewReader(payload))
	if err != nil {
		return "", err
	}
	req.Header.Set("X-Peer", strconv.Itoa(r.id))
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	var answer struct{ Status string }
	if resp.StatusCode != http.StatusOK || json.NewDecoder(resp.Body).Decode(&answer) != nil {
		return "", fmt.Errorf("provider answered %d", resp.StatusCode)
	}
	return answer.Status, nil
}
~~~

In `internal/metad/runtime.go`, start the driver:

<!-- edit: internal/metad/runtime.go -->
~~~go
	ckptRoot string          // where this peer keeps its checkpoints
	every    int             // entries between snapshots
~~~

Replace it with:

~~~go
	ckptRoot string          // where this peer keeps its checkpoints
	payments string          // the payment provider's socket, if any
	every    int             // entries between snapshots
~~~

<!-- edit: internal/metad/runtime.go -->
~~~go
	defer wire.close()
	tick := time.NewTicker(25 * time.Millisecond)
~~~

Replace it with:

~~~go
	defer wire.close()
	if r.res != nil && r.payments != "" {
		go r.drivePayments(ctx)
	}
	tick := time.NewTicker(25 * time.Millisecond)
~~~

In `cmd/metad/main.go`, add the `-payments` flag:

<!-- edit: cmd/metad/main.go -->
~~~go
	every := flag.Int("snapshot-every", 512, "entries between snapshots when reservations are on")
	flag.Parse()
~~~

Replace it with:

~~~go
	every := flag.Int("snapshot-every", 512, "entries between snapshots when reservations are on")
	payments := flag.String("payments", "", "payment provider's Unix socket; the leader charges through it")
	flag.Parse()
~~~

<!-- edit: cmd/metad/main.go -->
~~~go
		node.EnableReservations(resv.New(child, holdTTL.Milliseconds()), graph, *checkpoints, *every)
	}
~~~

Replace it with:

~~~go
		node.EnableReservations(resv.New(child, holdTTL.Milliseconds()), graph, *checkpoints, *every)
		if *payments != "" {
			node.EnablePayments(*payments)
		}
	}
~~~

In `cmd/resctl/main.go`, add `pay`:

<!-- edit: cmd/resctl/main.go -->
~~~go
//	resctl -peers A,B,C offer REQUEST PAX LEG/CLASS [LEG/CLASS...]
//	resctl -peers A,B,C hold|ticket|check_in|board|cancel REQUEST ORDER
//	resctl -peers A,B,C [-peer N] get ORDER
~~~

Replace it with:

~~~go
//	resctl -peers A,B,C offer REQUEST PAX LEG/CLASS [LEG/CLASS...]
//	resctl -peers A,B,C hold|ticket|check_in|board|cancel|pay REQUEST ORDER
//	resctl -peers A,B,C [-peer N] get ORDER
~~~

<!-- edit: cmd/resctl/main.go -->
~~~go
		return show(g.send(resv.Request{Kind: "offer", ID: rest[0], Segments: segs, Pax: uint32(pax)}))
	case strings.Contains(" hold ticket check_in board cancel ", " "+cmd+" ") && len(rest) == 2:
		return show(g.send(resv.Request{Kind: cmd, ID: rest[0], Order: rest[1]}))
~~~

Replace it with:

~~~go
		return show(g.send(resv.Request{Kind: "offer", ID: rest[0], Segments: segs, Pax: uint32(pax)}))
	case strings.Contains(" hold ticket check_in board cancel pay ", " "+cmd+" ") && len(rest) == 2:
		return show(g.send(resv.Request{Kind: cmd, ID: rest[0], Order: rest[1]}))
~~~

</details>

### Step 6: Build a provider you can script

You need a provider that misbehaves on command. `paysim` listens on a Unix socket and keeps a ledger. A charge is idempotent by key: the first call decides the outcome, and every later call with that key gets the same answer and charges nothing. `POST /script` makes chosen keys decline, answer late, or capture and then drop the connection without replying. `GET /ledger` shows each key's status, how many calls it got, and from which peers.

<details>
<summary>Implementation</summary>

Create `cmd/paysim/main.go`:

<!-- file: cmd/paysim/main.go -->
~~~go
// Command paysim is a payment provider for the lab. Charges are idempotent
// by key: the first call decides, and every later call with the same key
// gets the same answer. A script makes chosen keys decline, answer late, or
// capture and then drop the reply.
//
//	paysim -listen PATH
package main

import (
	"encoding/json"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"sync"
	"time"
)

type behaviour struct {
	Decline   bool `json:"decline,omitempty"`
	DelayMS   int  `json:"delay_ms,omitempty"`   // answer no sooner than this after the first call
	DropReply bool `json:"drop_reply,omitempty"` // capture, then close the connection unanswered
}

type charge struct {
	Amount      int64          `json:"amount"`
	Status      string         `json:"status"` // captured, declined, refunded
	ChargeCalls int            `json:"charge_calls"`
	RefundCalls int            `json:"refund_calls"`
	Callers     map[string]int `json:"callers"` // peer -> calls
	first       time.Time
	dropped     bool
}

type provider struct {
	mu      sync.Mutex
	script  map[string]behaviour
	charges map[string]*charge
}

func (p *provider) chargeHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Key    string `json:"key"`
		Amount int64  `json:"amount"`
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil || req.Key == "" || req.Amount <= 0 {
		http.Error(w, "bad charge", http.StatusBadRequest)
		return
	}
	p.mu.Lock()
	c := p.charges[req.Key]
	b := p.script[req.Key]
	if c == nil {
		c = &charge{Amount: req.Amount, Status: "captured", Callers: map[string]int{}, first: time.Now()}
		if b.Decline {
			c.Status = "declined"
		}
		p.charges[req.Key] = c
	}
	c.ChargeCalls++
	c.Callers[r.Header.Get("X-Peer")]++
	wait := time.Until(c.first.Add(time.Duration(b.DelayMS) * time.Millisecond))
	drop := b.DropReply && !c.dropped
	c.dropped = c.dropped || drop
	status := c.Status
	p.mu.Unlock()

	if wait > 0 {
		select {
		case <-time.After(wait):
		case <-r.Context().Done():
			return // the caller gave up; the charge stands
		}
	}
	if drop {
		// The money is taken, but the answer never arrives.
		if conn, _, err := http.NewResponseController(w).Hijack(); err == nil {
			conn.Close()
		}
		return
	}
	json.NewEncoder(w).Encode(map[string]string{"key": req.Key, "status": status})
}

func (p *provider) refundHandler(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Key string `json:"key"`
	}
	if json.NewDecoder(r.Body).Decode(&req) != nil {
		http.Error(w, "bad refund", http.StatusBadRequest)
		return
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	c := p.charges[req.Key]
	if c == nil || c.Status == "declined" {
		http.Error(w, "nothing to refund", http.StatusConflict)
		return
	}
	c.RefundCalls++
	c.Status = "refunded"
	json.NewEncoder(w).Encode(map[string]string{"key": req.Key, "status": c.Status})
}

func main() {
	listen := flag.String("listen", "", "Unix socket path")
	flag.Parse()
	if *listen == "" {
		log.Fatal("supply -listen")
	}
	os.Remove(*listen)
	ln, err := net.Listen("unix", *listen)
	if err != nil {
		log.Fatal(err)
	}
	p := &provider{script: map[string]behaviour{}, charges: map[string]*charge{}}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /charge", p.chargeHandler)
	mux.HandleFunc("POST /refund", p.refundHandler)
	mux.HandleFunc("POST /script", func(w http.ResponseWriter, r *http.Request) {
		var s map[string]behaviour
		if json.NewDecoder(r.Body).Decode(&s) != nil {
			http.Error(w, "bad script", http.StatusBadRequest)
			return
		}
		p.mu.Lock()
		for k, b := range s {
			p.script[k] = b
		}
		p.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("GET /ledger", func(w http.ResponseWriter, r *http.Request) {
		p.mu.Lock()
		defer p.mu.Unlock()
		json.NewEncoder(w).Encode(p.charges)
	})
	log.Fatal(http.Serve(ln, mux))
}
~~~

</details>

### Step 7: Run every ending through the cluster

Mode `payments` starts `paysim` from the `PAYSIM` path, gives the peers 2-second holds so expiry happens within the test, and books five orders. It scripts four of them: one declines, one answers after 3.5 s, one drops its reply, and one answers after 400 ms. Then all five pay, and 150 ms later, while that last charge is in flight, the lab kills the leader.

When every payment has settled, the lab restarts the old leader, checks the digests agree, and prints each order beside the provider's ledger. The last check is the one that matters: for the three orders whose charges finished before the kill, only the leader may ever have called the provider.

<details>
<summary>Implementation</summary>

In `lab/reservations.py`:

<!-- edit: lab/reservations.py -->
~~~python
import tempfile
~~~

Replace it with:

~~~python
import tempfile
import time
~~~

<!-- edit: lab/reservations.py -->
~~~python

    def __init__(self, root, metad, writer, inv, timetable, hold_ttl="15m", every=64):
        super().__init__(root, metad, writer)
        self.inv, self.timetable, self.hold_ttl, self.every = inv, timetable, hold_ttl, every
~~~

Replace it with:

~~~python

    def __init__(self, root, metad, writer, inv, timetable, hold_ttl="15m", every=64, payments=None):
        super().__init__(root, metad, writer)
        self.inv, self.timetable, self.hold_ttl, self.every = inv, timetable, hold_ttl, every
        self.payments = payments
~~~

<!-- edit: lab/reservations.py -->
~~~python
                "-hold-ttl", self.hold_ttl, "-checkpoints", str(self.checkpoints(peer)),
                "-snapshot-every", str(self.every)]
~~~

Replace it with:

~~~python
                "-hold-ttl", self.hold_ttl, "-checkpoints", str(self.checkpoints(peer)),
                "-snapshot-every", str(self.every),
                *(["-payments", str(self.payments)] if self.payments else [])]
~~~

<!-- edit: lab/reservations.py -->
~~~python

def main(mode, metad, writer, inv, timetable):
    with tempfile.TemporaryDirectory(prefix="res-", dir="/tmp") as temporary:
        with ReservationCluster(Path(temporary), metad, writer, inv, timetable) as cluster:
            replicate(cluster)
            if mode == "checkpoints":
                install(cluster)
                restart(cluster)
~~~

Replace it with:

~~~python

class Provider:
    """The lab's payment provider, a paysim process on a Unix socket."""

    def __init__(self, root):
        self.sock = root / "pay.sock"
        self.log = (root / "paysim.log").open("wb")
        self.process = subprocess.Popen([os.environ["PAYSIM"], "-listen", str(self.sock)],
                                        stdout=self.log, stderr=subprocess.STDOUT)
        until(lambda: self.sock.exists(), "paysim to listen")

    def script(self, behaviours):
        code, _ = request(self.sock, "POST", "/script", json.dumps(behaviours).encode())
        assert code == 204, code

    def ledger(self):
        code, body = request(self.sock, "GET", "/ledger")
        assert code == 200, code
        return json.loads(body)

    def close(self):
        self.process.kill()
        self.process.wait()
        self.log.close()


def order(cluster, order_id, peer=1):
    return json.loads(cluster.ctl("get", order_id, peer=peer).partition(": ")[2])


def settled(cluster, ids, alive):
    def check():
        leader = cluster.leader(alive)["ID"]
        found = {i: order(cluster, i, peer=leader) for i in ids}
        done = all(f.get("payment", {}).get("status") not in ("pending", "refunding") for f in found.values())
        return done and found
    return until(check, "every payment to settle", timeout=20)


def payments(cluster, provider):
    """Each saga ending, and a leader killed while its charge is in flight."""
    leader = cluster.leader()["ID"]
    names = ["paid", "declined", "too-late", "lost-reply", "leader-killed"]
    ids = []
    for i, name in enumerate(names):
        offer = cluster.send("offer", f"{name}-offer", "2", f"F00{10 + i}/M")
        held = cluster.send("hold", f"{name}-hold", offer["order"]["ID"])
        assert held.get("error") is None, held
        ids.append(offer["order"]["ID"])
    provider.script({
        f"{ids[1]}-pay": {"decline": True},
        f"{ids[2]}-pay": {"delay_ms": 3500},      # longer than the 2 s hold
        f"{ids[3]}-pay": {"drop_reply": True},
        f"{ids[4]}-pay": {"delay_ms": 400},       # in flight when the leader dies
    })
    for name, order_id in zip(names[:4], ids):
        cluster.send("pay", f"{name}-pay", order_id)
    cluster.send("pay", "leader-killed-pay", ids[4])
    time.sleep(0.15)  # the leader has called the provider and is waiting
    cluster.stop(leader, force=True)
    print(f"killed leader {leader} with {ids[4]}'s charge in flight")
    found = settled(cluster, ids, [p for p in cluster.ids if p != leader])
    cluster.start(leader)
    until(lambda: cluster.status(leader), "the old leader to restart")
    agree(cluster)
    ledger = provider.ledger()
    for name, order_id in zip(names, ids):
        f, charge = found[order_id], ledger[f"{order_id}-pay"]
        print(f"{order_id} {name:13} order {f['order']['State']:9} payment {f['payment']['status']:9} "
              f"provider {charge['status']:8} charge calls {charge['charge_calls']} from peers {sorted(charge['callers'])}")
    expected = {"paid": ("ticketed", "captured"), "declined": ("cancelled", "declined"),
                "too-late": ("expired", "refunded"), "lost-reply": ("ticketed", "captured"),
                "leader-killed": ("ticketed", "captured")}
    for name, order_id in zip(names, ids):
        f = found[order_id]
        assert (f["order"]["State"], f["payment"]["status"]) == expected[name], (name, f)
        assert ledger[f"{order_id}-pay"]["status"] == f["payment"]["status"], (name, ledger)
    # With no leader change, only the leader may ever call the provider.
    for name, order_id in zip(names, ids):
        callers = ledger[f"{order_id}-pay"]["callers"]
        if name in ("paid", "declined", "lost-reply"):
            assert list(callers) == [str(leader)], f"{name}: charged by peers {sorted(callers)}"
    print(f"every charge without a leader change came only from leader {leader}")
    return ids


def main(mode, metad, writer, inv, timetable):
    with tempfile.TemporaryDirectory(prefix="res-", dir="/tmp") as temporary:
        root = Path(temporary)
        provider = Provider(root) if mode == "payments" else None
        try:
            ttl = "2s" if provider else "15m"
            with ReservationCluster(root, metad, writer, inv, timetable, hold_ttl=ttl,
                                    payments=provider and provider.sock) as cluster:
                replicate(cluster)
                if mode == "checkpoints":
                    install(cluster)
                    restart(cluster)
                if mode == "payments":
                    payments(cluster, provider)
        finally:
            if provider:
                provider.close()
~~~

</details>

~~~bash
go build -race -o bin/metad ./cmd/metad
go build -o bin/resctl ./cmd/resctl
go build -o bin/paysim ./cmd/paysim
export PAYSIM=$PWD/bin/paysim
python3 -B lab/reservations.py payments bin/metad "$METAD_WAL_WRITER" "$INV_BIN" day.csv
~~~

<!-- run: go build -race -o bin/metad ./cmd/metad && go build -o bin/resctl ./cmd/resctl && go build -o bin/paysim ./cmd/paysim && PAYSIM=$PWD/bin/paysim RESCTL=$PWD/bin/resctl python3 -B lab/reservations.py payments bin/metad $PWD/klog/target/debug/metad-wal $PWD/inventory/target/debug/inv day.csv -->

~~~text
loaded 274 legs
booked o1 through leader 1; the retried hold answered ticketed
peer 1: applied 279, digest 059a33766e03b59f-9c24f9d06bc3cc47
peer 2: applied 279, digest 059a33766e03b59f-9c24f9d06bc3cc47
peer 3: applied 279, digest 059a33766e03b59f-9c24f9d06bc3cc47
peer 2: {"applied":279,"order":{"ID":"o1","Segments":[{"Leg":"F0001","Class":"M"}],"Pax":2,"State":"ticketed","Holds":[1],"Seats":null,"Deadline":1798134730788}}
killed leader 1 with o6's charge in flight
o2 paid          order ticketed  payment captured  provider captured charge calls 1 from peers ['1']
o3 declined      order cancelled payment declined  provider declined charge calls 1 from peers ['1']
o4 too-late      order expired   payment refunded  provider refunded charge calls 7 from peers ['1', '2']
o5 lost-reply    order ticketed  payment captured  provider captured charge calls 2 from peers ['1']
o6 leader-killed order ticketed  payment captured  provider captured charge calls 2 from peers ['1', '2']
every charge without a leader change came only from leader 1
~~~

Read the call counts. **o4** got 7 calls: the provider held each one for up to 3.5 s, the driver gave up after 500 ms and called again with the same key, and after the kill the new leader carried on. Seven calls, one charge, and when the answer finally arrived the holds were gone, so the money went back. **o5** got 2 calls: the first captured and lost its reply, the retry got `captured`. **o6** was called by the old leader and then the new one, and charged once. Your leader numbers and call counts will differ; the endings won't.

## Break it

Do it the obvious way: charge in apply. In `applyReservation` in `internal/metad/runtime.go`, after `r.res.Apply` succeeds for a `pay`, look up the payment and call the provider:

~~~go
reply, err := r.res.Apply(entry.Index, entry.Command.At, req)
if err == nil && req.Kind == "pay" && r.payments != "" {
	// BROKEN: a side effect inside apply runs on every peer.
	if p, ok := r.res.Payment(req.Order); ok {
		client := &http.Client{Transport: &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", r.payments)
		}}}
		go r.callProvider(client, "/charge", map[string]any{"key": p.Key, "amount": p.Amount})
	}
}
return reply, err
~~~

Rebuild `metad` and run `payments` again:

~~~text
killed leader 3 with o6's charge in flight
o2 paid          order ticketed  payment captured  provider captured charge calls 5 from peers ['1', '2', '3']
o3 declined      order cancelled payment declined  provider declined charge calls 5 from peers ['1', '2', '3']
o4 too-late      order expired   payment refunded  provider refunded charge calls 11 from peers ['1', '2', '3']
o5 lost-reply    order ticketed  payment captured  provider captured charge calls 5 from peers ['1', '2', '3']
o6 leader-killed order ticketed  payment captured  provider captured charge calls 6 from peers ['1', '2', '3']
AssertionError: paid: charged by peers ['1', '2', '3']
~~~

Every order was charged by all three peers. The paid order got 5 calls: three peers applied `pay`, the driver made its own call, and the restarted peer replayed its log and applied `pay` again. Every ending still looks right, and the money is right too, but only because `paysim` honours the key. A provider that didn't would have taken five payments. That's why the lab checks *who called*, not just the ledger's totals. Restore `applyReservation`.

## Check it

- [ ] `TestSagaEndings` passes: captured, declined, and captured-too-late-then-refunded, with a duplicate result ignored
- [ ] `TestClientsCannotSettlePayments` passes, and fails without the `Outcome` check
- [ ] `payments` passes, with o5 and o6 charged once despite two calls
- [ ] With a charge in apply, the lab fails with `charged by peers ['1', '2', '3']`
- [ ] You can say why the driver can run on a deposed leader without charging twice

## If it goes wrong

| Symptom | Likely cause | Fix |
|---|---|---|
| `timed out waiting for every payment to settle` | No peer runs the driver: `-payments` wasn't passed, or `PAYSIM` isn't set | Check the lab started `paysim` and the peers got `-payments` |
| A payment stays `pending` forever | The provider's answer never reaches the log: `submit` isn't being called, or the result's ID fails `validRequest` | The driver calls `submit` directly, not `POST /res` |
| o4 ends `ticketed`, not `expired` | The tick never ran, so the holds outlived the 3.5 s delay | Check `Work` reports `due` and the driver proposes `tick` |
| Digests differ after the run | Something in `pay` or `paymentResult` depends on more than the entry: the wall clock, or map order | `Work` sorts; apply must not read `time.Now` |
| `charged by peers ['1', '2']` for the paid order | A charge is still made outside the leader-only driver | Search for `callProvider`; only `drivePayments` may call it |
