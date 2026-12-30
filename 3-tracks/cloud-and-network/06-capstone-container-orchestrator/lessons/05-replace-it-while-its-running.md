# 05 Replace it while it's running

> Container orchestrator capstone · Week 2 · Time: ~5 h · Builds on: 04

## The problem

Version 2 is ready. So far, `Step` would delete every old replica at once and then start the new ones. For half a second, there'd be nobody.

One after the other is better, but not enough. A replica that gets stopped has requests in progress. The door may send it another one in that very moment, because its list is 100 ms old. And what if version 2 doesn't start at all?

## The mental model

Two rules decide the order. Never fewer *ready* replicas than were asked for, and never more than one extra:

~~~text
  asked for: 3        ready
  old old old           3
  old old old NEW       3     one extra, still starting
  old old old new       4     it answers: now an old one may go
  old old ··· new       3     (draining)
  old old NEW new       3     and again
~~~

And stopping has two halves. In between, the control plane waits for the doors:

~~~text
  orchd                          door                          web-1
    │ web-1 is draining            │                              │
    │◀── "I use web-1, web-2" ─────│ ── request ─────────────────▶│
    │─── list without web-1 ──────▶│    sends it nothing new      │ answers
    │◀── "I use web-1, web-2" ─────│    but still waits for one   │
    │◀── "I use web-2" ────────────│ ◀─────────────── the answer ─│
    │ now web-1 may stop ─────────────────────────────────────────▶
~~~

The door tells the truth about itself: which replicas it still uses. The control plane doesn't guess with a pause of five seconds. It *knows*.

## The pattern

**Take away the reason before you take away the thing.** First nobody sends it anything new, then everybody finishes, then it goes. Databases drop columns that way, DNS names move that way, and it's how you turn off a server that others depend on.

It needs somebody who can say "I'm done with it". Silence doesn't count. A door that hasn't reported may be slow, and may still be sending.

## Build it

### Step 1: A replica that's on its way out

<!-- edit: control/cluster/cluster.go -->
~~~go
const Lease = 2 * time.Second
~~~

Replace it with:

~~~go
const Lease = 2 * time.Second

// Surge is how many replicas a service may have for a while above what was asked for.
const Surge = 1

// DrainLimit is how long a replica may take over its last requests.
const DrainLimit = 30 * time.Second
~~~

<!-- edit: control/cluster/cluster.go -->
~~~go
	place.Size
	Node string `json:"node"` // empty while there's no room for it
}
~~~

Replace it with:

~~~go
	place.Size
	Node     string `json:"node"`     // empty while there's no room for it
	Draining bool   `json:"draining"` // it finishes what it has, and then it goes
}

// runs says whether a replica is what the service asks for now.
func (r Replica) runs(s Service) bool {
	return r.Image == s.Image && r.Port == s.Port && r.Size == s.Size
}
~~~

<!-- edit: control/cluster/cluster.go -->
~~~go

// Cluster is all of it. Its methods may be called at the same time.
~~~

Replace it with:

~~~go

// door is what we know about a front door. It isn't saved either.
type door struct {
	using []string
	seen  time.Time
}

// Cluster is all of it. Its methods may be called at the same time.
~~~

<!-- edit: control/cluster/cluster.go -->
~~~go
	nodes    map[string]*node
	start    time.Time
~~~

Replace it with:

~~~go
	nodes    map[string]*node
	doors    map[string]*door
	drains   map[string]time.Time // since when we wait for the doors to let go of a replica
	start    time.Time
~~~

<!-- edit: control/cluster/cluster.go -->
~~~go
	return &Cluster{
		saved: saved, file: file, nodes: map[string]*node{}, start: now(), now: now, strategy: strategy,
	}, nil
~~~

Replace it with:

~~~go
	return &Cluster{
		saved: saved, file: file, start: now(), now: now, strategy: strategy,
		nodes: map[string]*node{}, doors: map[string]*door{}, drains: map[string]time.Time{},
	}, nil
~~~

<!-- edit: control/cluster/cluster.go -->
~~~go

// Endpoints is the list for the front door.
func (c *Cluster) Endpoints() ([]Endpoint, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	list := []Endpoint{}
	for _, r := range slices.SortedFunc(maps.Values(c.saved.Replicas), byID) {
		if r.Node != "" && c.nodes[r.Node] == nil && c.alive(r.Node) {
			// We've just started. A short list would be worse than none.
			return nil, fmt.Errorf("node %s hasn't said anything yet", r.Node)
		}
		if c.ready(r) {
			report, _ := c.report(r)
~~~

Replace it with:

~~~go

// Door is a front door saying which replicas it still uses. It gets the list of those that it
// should use.
func (c *Cluster) Door(name string, using []string) ([]Endpoint, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.doors[name] = &door{using: using, seen: c.now()}
	list := []Endpoint{}
	for _, r := range slices.SortedFunc(maps.Values(c.saved.Replicas), byID) {
		if c.unknown(r) {
			// We've just started. A short list would be worse than none.
			return nil, fmt.Errorf("node %s hasn't said anything yet", r.Node)
		}
		if c.ready(r) && !r.Draining {
			report, _ := c.report(r)
~~~

<!-- edit: control/cluster/cluster.go -->
~~~go

// Step compares what should be with what is, and brings them closer. It doesn't remember what it
~~~

Replace it with:

~~~go

// unknown says that we haven't heard from its node since our own start, and still wait for that.
func (c *Cluster) unknown(r Replica) bool {
	return r.Node != "" && c.nodes[r.Node] == nil && c.alive(r.Node)
}

// Step compares what should be with what is, and brings them closer. It doesn't remember what it
~~~

<!-- edit: control/cluster/cluster.go -->
~~~go
		for id, r := range next.Replicas {
			s, ok := next.Services[r.Service]
			switch {
			case !ok || r.Image != s.Image || r.Port != s.Port || r.Size != s.Size:
				delete(next.Replicas, id) // nobody wants this one any more
			case r.Node != "" && !c.alive(r.Node):
				log.Printf("%s: node %s is silent, so it needs a new place", id, r.Node)
				delete(next.Replicas, id) // it gets no new node. A new replica does
			}
		}
		for _, name := range slices.Sorted(maps.Keys(next.Services)) {
			s := next.Services[name]
			replicas := next.of(name)
			for range s.Replicas - len(replicas) {
				id := name + "-" + strings.ToLower(rand.Text()[:6])
				next.Replicas[id] = Replica{ID: id, Service: name, Image: s.Image, Port: s.Port, Size: s.Size}
			}
			// Too many? Those that aren't running go first.
			slices.SortStableFunc(replicas, func(a, b Replica) int {
				return cmp.Compare(b2i(c.ready(b)), b2i(c.ready(a)))
			})
			for len(replicas) > s.Replicas {
				delete(next.Replicas, replicas[len(replicas)-1].ID)
				replicas = replicas[:len(replicas)-1]
			}
		}
		c.placeAll(next)
	})
}
~~~

Replace it with:

~~~go
		for id, r := range next.Replicas {
			switch {
			case r.Node != "" && !c.alive(r.Node):
				log.Printf("%s: node %s is silent, so it needs a new place", id, r.Node)
				delete(next.Replicas, id) // it gets no new node. A new replica does
			case r.Draining && c.drained(id):
				delete(next.Replicas, id) // now its node stops it
			}
		}
		maps.DeleteFunc(c.drains, func(id string, _ time.Time) bool {
			_, still := next.Replicas[id]
			return !still
		})
		for _, r := range next.Replicas {
			if _, ok := next.Services[r.Service]; !ok {
				drain(next, r)
			}
		}
		for _, name := range slices.Sorted(maps.Keys(next.Services)) {
			c.roll(next, next.Services[name])
		}
		c.placeAll(next)
	})
}

// roll brings one service closer to what was asked for: the right number of replicas, all of them
// as they should be now. Old ones that are ready stay until enough others are.
func (c *Cluster) roll(next *State, s Service) {
	var good, old []Replica
	ready := 0
	for _, r := range next.of(s.Name) {
		switch {
		case r.Draining:
			continue
		case c.unknown(r):
			return // whatever we did now, we'd do it without knowing what's ready
		case r.runs(s):
			good = append(good, r)
		default:
			old = append(old, r)
		}
		ready += b2i(c.ready(r))
	}
	// Those that aren't ready serve nobody, so they are the first to go.
	readyLast := func(a, b Replica) int { return cmp.Compare(b2i(c.ready(a)), b2i(c.ready(b))) }
	slices.SortStableFunc(good, readyLast)
	slices.SortStableFunc(old, readyLast)
	for len(good) > s.Replicas {
		ready -= b2i(c.ready(good[0]))
		drain(next, good[0])
		good = good[1:]
	}
	for len(old) > 0 && (!c.ready(old[0]) || ready > s.Replicas) {
		ready -= b2i(c.ready(old[0]))
		drain(next, old[0])
		old = old[1:]
	}
	for n := len(good); n < s.Replicas && n+len(old) < s.Replicas+Surge; n++ {
		id := s.Name + "-" + strings.ToLower(rand.Text()[:6])
		next.Replicas[id] = Replica{ID: id, Service: s.Name, Image: s.Image, Port: s.Port, Size: s.Size}
	}
}

// drain is the first half of stopping: the doors send nothing new to it.
func drain(next *State, r Replica) {
	if r.Node == "" {
		delete(next.Replicas, r.ID) // it has never run anywhere
		return
	}
	r.Draining = true
	next.Replicas[r.ID] = r
}

// drained says whether the second half may come: every door has told us, after we made the
// decision, that it has nothing to do with this replica any more.
func (c *Cluster) drained(id string) bool {
	since, ok := c.drains[id]
	if !ok {
		c.drains[id] = c.now()
		return false
	}
	if c.now().Sub(since) > DrainLimit {
		log.Printf("%s still has requests after %v, and has to go now", id, DrainLimit)
		return true
	}
	if c.now().Sub(c.start) < Lease {
		return false // there may be doors that we haven't heard from yet
	}
	for _, d := range c.doors {
		live := c.now().Sub(d.seen) < Lease
		if live && (!d.seen.After(since) || slices.Contains(d.using, id)) {
			return false
		}
	}
	return true
}
~~~

Take `roll` first. It counts what's ready *now*, and from that alone decides on the next step. It doesn't remember that a rollout is going on, because there's no such thing: there are only replicas that aren't as they should be. So nothing special happens when you change your mind halfway, or when `orchd` restarts in the middle.

- **An old replica that isn't ready goes at once.** It serves nobody. Otherwise a version that never worked couldn't be replaced: `roll` would wait for ready replicas that will never come.
- **`c.unknown(r)` stops everything.** After a restart, `orchd` hasn't heard from some nodes yet, and all their replicas look as if they weren't ready. By the rule above, they'd be thrown away at once, all of them. There it is again, "I don't know" mistaken for "no".

Then `drained`, the second half. Every line in it is there because of one way to be wrong:

- `d.seen.After(since)`: the door's last report may be older than the decision. Since then, it may have started to use the replica.
- `Lease`, twice: a door that's been silent for two seconds is dead, or we'd wait for it forever. And just after our own start, there may be doors that we haven't heard from.
- `DrainLimit`: somebody may hold a connection open for hours.

<!-- edit: control/cluster/status.go -->
~~~go
	Replica
	Report Report `json:"report"`
~~~

Replace it with:

~~~go
	Replica
	New    bool   `json:"new"` // it's what the service asks for now
	Report Report `json:"report"`
~~~

<!-- edit: control/cluster/status.go -->
~~~go
				report.State = "sent" // the node hasn't said anything about it yet
			}
			s.Ready += b2i(report.State == "ready")
			s.All = append(s.All, ReplicaStatus{r, report})
		}
~~~

Replace it with:

~~~go
				report.State = "sent" // the node hasn't said anything about it yet
			case r.Draining:
				report.State = "draining"
			}
			s.Ready += b2i(report.State == "ready")
			s.All = append(s.All, ReplicaStatus{r, r.runs(s.Service), report})
		}
~~~

<!-- edit: control/api/api.go -->
~~~go
	mux.HandleFunc("POST /doors/{name}/sync", func(w http.ResponseWriter, r *http.Request) {
		list, err := c.Endpoints()
		if err != nil {
~~~

Replace it with:

~~~go
	mux.HandleFunc("POST /doors/{name}/sync", func(w http.ResponseWriter, r *http.Request) {
		var using []string
		if !read(w, r, &using) {
			return
		}
		list, err := c.Door(r.PathValue("name"), using)
		if err != nil {
~~~

### Step 2: Test every way to be wrong

The world gets a door. On every tick, it checks that whatever the door uses is really ready:

<!-- edit: control/cluster/cluster_test.go -->
~~~go
	stuck bool                         // nothing ever gets ready, or stops
}
~~~

Replace it with:

~~~go
	stuck bool                         // nothing ever gets ready, or stops
	door  bool                         // there's a front door
	using []string                     // what it has on its list
	busy  []string                     // where it still waits for an answer
}
~~~

<!-- edit: control/cluster/cluster_test.go -->
~~~go
	w.restart()
	return w
~~~

Replace it with:

~~~go
	w.restart()
	w.ticks(25) // for one lease after its start, the control plane isn't sure of anything
	return w
~~~

<!-- edit: control/cluster/cluster_test.go -->
~~~go
	}
	if err := w.Step(); err != nil {
		w.Fatal(err)
	}
~~~

Replace it with:

~~~go
	}
	if w.door {
		w.knock()
	}
	if err := w.Step(); err != nil {
		w.Fatal(err)
	}
}

// knock is the door syncing once. It fails if the door has a replica on its list that isn't ready.
func (w *world) knock() {
	if list, err := w.Door("door", slices.Concat(w.using, w.busy)); err == nil {
		w.using = nil
		for _, e := range list {
			w.using = append(w.using, e.ID)
		}
	}
	for _, id := range slices.Concat(w.using, w.busy) {
		if !slices.ContainsFunc(slices.Collect(maps.Values(w.nodes)), func(has map[string]string) bool {
			return has[id] == "ready"
		}) {
			w.Fatalf("the door uses %s, and that isn't ready: %v", id, w.nodes)
		}
	}
~~~

<!-- edit: control/cluster/cluster_test.go -->
~~~go
	}
	w.ticks(30)
	if now := w.want(3); !slices.Equal(before, now) {
~~~

Replace it with:

~~~go
	}
	w.ticks(5)
	if now := w.want(3); !slices.Equal(before, now) {
~~~

<!-- edit: control/cluster/cluster_test.go -->
~~~go
	w.ticks(5)
	if list, err := w.Endpoints(); err != nil || len(list) != 3 || !strings.Contains(list[0].Address, "/web-") {
		t.Fatalf("%v, %v", list, err)
~~~

Replace it with:

~~~go
	w.ticks(5)
	if list, err := w.Door("door", nil); err != nil || len(list) != 3 || !strings.Contains(list[0].Address, "/web-") {
		t.Fatalf("%v, %v", list, err)
~~~

<!-- edit: control/cluster/cluster_test.go -->
~~~go
	w.Sync("a", place.Size{CPU: 1000, Memory: 1000}, nil) // the others will say something soon
	if list, err := w.Endpoints(); err == nil {
		t.Fatalf("two nodes haven't said anything yet, and the door gets %v", list)
~~~

Replace it with:

~~~go
	w.Sync("a", place.Size{CPU: 1000, Memory: 1000}, nil) // the others will say something soon
	if list, err := w.Door("door", nil); err == nil {
		t.Fatalf("two nodes haven't said anything yet, and the door gets %v", list)
~~~

<!-- edit: control/cluster/cluster_test.go -->
~~~go
	w.ticks(25) // or never. Then we go on without them
	if list, err := w.Endpoints(); err != nil || len(list) != 3 {
		t.Fatalf("%v, %v", list, err)
	}
}
~~~

Replace it with:

~~~go
	w.ticks(25) // or never. Then we go on without them
	if list, err := w.Door("door", nil); err != nil || len(list) != 3 {
		t.Fatalf("%v, %v", list, err)
	}
}

// next is web with another image.
func next() Service {
	s := web
	s.Image = strings.Replace(s.Image, "0123", "4567", 1)
	return s
}

// roll ticks until every replica is what was asked for. It fails if there are ever fewer than n
// ready ones, or more than n and one that aren't on their way out.
func (w *world) roll(s Service, n int) {
	w.Helper()
	w.apply(s)
	for range 200 {
		w.tick()
		status := w.Status().Services[0]
		good, all := 0, 0
		for _, r := range status.All {
			good += b2i(r.New && r.Report.State == "ready")
			all += b2i(!r.Draining)
		}
		if status.Ready < n || all > n+Surge {
			w.Fatalf("%d of %d replicas are ready, want at least %d of at most %d", status.Ready, all, n, n+Surge)
		}
		if good == len(status.All) && good == s.Replicas {
			w.ticks(2) // the last one is stopping
			return
		}
	}
	w.Fatalf("it never ended: %+v", w.Status().Services)
}

func TestARolloutKeepsEnoughReady(t *testing.T) {
	w := newWorld(t, "a", "b", "c")
	w.door = true
	w.apply(web)
	w.ticks(5)
	before := w.want(3)
	w.roll(next(), 3)
	for _, id := range w.want(3) {
		if slices.Contains(before, id) {
			t.Fatalf("%s is still the old one", id)
		}
	}
	w.roll(web, 3) // and back
}

func TestARestartInTheMiddleOfARollout(t *testing.T) {
	for after := range 20 {
		w := newWorld(t, "a", "b", "c")
		w.door = true
		w.apply(web)
		w.ticks(5)
		w.apply(next())
		w.ticks(after)
		w.restart()
		if err := w.Step(); err != nil {
			t.Fatal(err)
		}
		w.tick() // and now we know again what's ready
		w.roll(next(), 3)
	}
}

func TestAVersionThatNeverWorksReplacesNothing(t *testing.T) {
	w := newWorld(t, "a", "b", "c")
	w.door = true
	w.apply(web)
	w.ticks(5)
	before := w.want(3)
	w.stuck = true
	w.apply(next())
	w.ticks(300)
	if status := w.Status().Services[0]; status.Ready != 3 || len(status.All) != 4 {
		t.Fatalf("%d of %d are ready, want the 3 old ones and a new one", status.Ready, len(status.All))
	}
	w.stuck = false
	w.roll(web, 3)
	if now := w.want(3); !slices.Equal(before, now) {
		t.Fatalf("going back replaced %v by %v, and nothing was wrong with them", before, now)
	}
}

func TestTheLastRequestGetsItsAnswer(t *testing.T) {
	w := newWorld(t, "a", "b", "c")
	w.door = true
	w.apply(web)
	w.ticks(5)
	w.busy = w.want(3)[:1]
	w.apply(next())
	w.ticks(100) // 10 s. knock fails if the replica is stopped
	w.busy = nil
	w.ticks(5)
	for _, r := range w.Status().Services[0].All {
		if !r.New {
			t.Fatalf("%s has nothing to do, and is still here", r.ID)
		}
	}
	w.busy = w.want(3)[:1]
	w.apply(web)
	w.ticks(200)   // 20 s
	w.door = false // and now the door dies, with the request
	w.ticks(25)
	w.want(3)
	if n := len(w.Status().Services[0].All); n != 3 {
		t.Fatalf("a dead door keeps %d replicas alive", n-3)
	}
}

func TestNoNewsFromADoorIsNotGoodNews(t *testing.T) {
	w := newWorld(t, "a")
	w.apply(web)
	w.ticks(5)
	ids := w.want(3)
	// The door says that it uses nothing, and learns of three replicas. Then it's quiet for a second.
	if list, err := w.Door("door", nil); err != nil || len(list) != 3 {
		t.Fatalf("%v, %v", list, err)
	}
	if err := w.Delete("web"); err != nil {
		t.Fatal(err)
	}
	w.ticks(10)
	if now := w.want(3); !slices.Equal(ids, now) {
		t.Fatal("different replicas")
	}
	// The same if we're the ones who have forgotten that there is a door.
	w.restart()
	w.ticks(10)
	w.want(3)
	w.ticks(15)
	w.want(0)
}

func TestADrainHasAnEnd(t *testing.T) {
	w := newWorld(t, "a")
	w.apply(web)
	w.ticks(5)
	w.door = true
	w.tick()
	busy := w.want(3)[0]
	if err := w.Delete("web"); err != nil {
		t.Fatal(err)
	}
	w.door = false
	for range 400 {
		w.tick()
		if _, err := w.Door("door", []string{busy}); err != nil {
			t.Fatal(err)
		}
	}
	w.want(0)
}
~~~

`TestARestartInTheMiddleOfARollout` doesn't pick a clever moment for the restart. It tries twenty, one after the other.

~~~bash
go -C control vet ./... && go -C control test -race ./...
~~~

<!-- run: test -z "$(gofmt -l control)" && go -C control vet ./... && go -C control test -race ./... -->

### Step 3: Wait for it

`apply` returns at once, and the rollout goes on without you. A script needs to know how it ended:

<!-- edit: control/cmd/orchctl/main.go -->
~~~go
//
//	orchctl apply FILE.json | delete SERVICE | status
//
~~~

Replace it with:

~~~go
//
//	orchctl apply FILE.json | wait SERVICE | delete SERVICE | status
//
~~~

<!-- edit: control/cmd/orchctl/main.go -->
~~~go
	"strings"
~~~

Replace it with:

~~~go
	"strings"
	"time"
~~~

<!-- edit: control/cmd/orchctl/main.go -->
~~~go
	"switchyard/control/cluster"
)

func main() {
~~~

Replace it with:

~~~go
	"switchyard/control/cluster"
)

// patience is how long a rollout may take.
const patience = time.Minute

func main() {
~~~

<!-- edit: control/cmd/orchctl/main.go -->
~~~go
		return orchd.Call("DELETE", "/services/"+args[1], nil, nil)
	case len(args) == 1 && args[0] == "status":
~~~

Replace it with:

~~~go
		return orchd.Call("DELETE", "/services/"+args[1], nil, nil)
	case len(args) == 2 && args[0] == "wait":
		return wait(orchd, args[1])
	case len(args) == 1 && args[0] == "status":
~~~

<!-- edit: control/cmd/orchctl/main.go -->
~~~go
	}
	return errors.New("usage: orchctl apply FILE.json | delete SERVICE | status")
}
~~~

Replace it with:

~~~go
	}
	return errors.New("usage: orchctl apply FILE.json | wait SERVICE | delete SERVICE | status")
}
~~~

<!-- edit: control/cmd/orchctl/main.go -->
~~~go
	return nil
}
~~~

Replace it with:

~~~go
	return nil
}

// wait is for scripts: it ends when all replicas are what was asked for, or with an error.
func wait(orchd *api.Client, name string) error {
	why := "orchd doesn't know it"
	for end := time.Now().Add(patience); time.Now().Before(end); time.Sleep(200 * time.Millisecond) {
		var status cluster.Status
		if err := orchd.Call("GET", "/status", nil, &status); err != nil {
			why = err.Error()
			continue
		}
		for _, s := range status.Services {
			if s.Name != name {
				continue
			}
			good := 0
			for _, r := range s.All {
				if r.New && r.Report.State == "ready" {
					good++
				} else if r.New {
					why = strings.TrimSpace(fmt.Sprintf("%s is %s %s", r.ID, r.Report.State, r.Report.Why))
				}
			}
			if good == s.Replicas && good == len(s.All) {
				fmt.Printf("%s  %d of %[2]d ready  %s\n", name, good, short(s.Image))
				return nil
			}
		}
	}
	return fmt.Errorf("%s isn't there after %v: %s", name, patience, why)
}
~~~

The lab has to look more closely now, too. Four ready replicas may still be the old ones:

<!-- edit: lab/cluster.py -->
~~~python
    def ready(self, n: int) -> list[dict]:
        """The replicas, once there are exactly n and all are ready."""

        def check() -> object:
            all_of_them = self.replicas()
            good = [r for r in all_of_them if r["report"]["state"] == "ready"]
            return len(good) == len(all_of_them) == n and good
~~~

Replace it with:

~~~python
    def ready(self, n: int) -> list[dict]:
        """The replicas, once there are exactly n, and all are ready and what was asked for."""

        def check() -> object:
            all_of_them = self.replicas()
            good = [r for r in all_of_them if r["new"] and r["report"]["state"] == "ready"]
            return len(good) == len(all_of_them) == n and good
~~~

### Step 4: Roll out under load

<!-- file: lab/rollout.py -->
~~~python
"""Replaces versions under load, and counts the requests that got lost.

    lab/scope.sh python3 lab/rollout.py
"""

import tempfile
import time
from collections.abc import Callable
from pathlib import Path

from cluster import Cluster, remove

root = Path(tempfile.mkdtemp(prefix="rollout-")) / "lab"
lab = Cluster(root)


def roll(version: str) -> None:
    lab.apply(version, 4)
    lab.ctl("wait", "web")


def stuck() -> None:
    lab.apply("v3", 4)  # it never says that it's well
    time.sleep(3)
    print(lab.ctl("status").partition("\nnode")[0])


def orchd_dies() -> None:
    lab.apply("v2", 4)
    time.sleep(0.7)
    lab.kill("orchd")
    time.sleep(1)
    lab.start("orchd")
    lab.ctl("wait", "web")


def during(what: str, act: Callable[[], None], **load: object) -> None:
    print(f"-- {what}")
    requests = lab.load(**load)
    time.sleep(1)
    start = time.monotonic()
    act()
    print(f"took {time.monotonic() - start:.1f} s\n{requests.communicate()[0]}", end="", flush=True)


try:
    roll("v1")
    during("v1 to v2", lambda: roll("v2"))
    slow = {"path": "/slow?n=1000", "rate": 50}
    during("back to v1, and every request takes a second", lambda: roll("v1"), seconds=7, **slow)
    during("v3, which never works", stuck)
    during("back to v1", lambda: roll("v1"), seconds=3)
    during("v2, and orchd dies halfway", orchd_dies, seconds=7)
finally:
    lab.stop()
remove(root.parent)
~~~

~~~bash
lab/build.sh && lab/scope.sh python3 lab/rollout.py
~~~

<!-- run: lab/build.sh && lab/scope.sh python3 -B lab/rollout.py -->

~~~text
-- v1 to v2
took 2.2 s
1000 requests: p50 1.6 ms, p99 2.3 ms, slowest 7.1 ms
    559  v2
    441  v1
-- back to v1, and every request takes a second
took 2.8 s
350 requests: p50 1002.6 ms, p99 1004.1 ms, slowest 1023.5 ms
    255  v1
     95  v2
-- v3, which never works
web  4 of 4 ready  6632c790
  web-45puwj  7e0d9d66  c  ready     127.0.1.3:20002  
  web-4nzftc  7e0d9d66  a  ready     127.0.1.1:20003  
  web-azfqcs  7e0d9d66  a  ready     127.0.1.1:20004  
  web-gveppn  7e0d9d66  b  ready     127.0.1.2:20003  
  web-myxzzd  6632c790  b  starting  127.0.1.2:20004  
took 3.1 s
1000 requests: p50 1.6 ms, p99 2.2 ms, slowest 8.1 ms
   1000  v1
-- back to v1
took 0.4 s
600 requests: p50 1.6 ms, p99 2.1 ms, slowest 2.6 ms
    600  v1
-- v2, and orchd dies halfway
took 3.8 s
1400 requests: p50 1.6 ms, p99 2.4 ms, slowest 3.7 ms
    816  v2
    584  v1
~~~

- **No request was lost,** and all of them were `POST`s. In the second run, every request takes a second, and `web` drops everything the moment it's asked to stop. It was only asked when it had nothing left to do.
- **v3 does no harm.** One replica of it tries and fails, and the old version serves. Nobody had to notice, and "back to v1" only has to remove the one that failed. `orchctl wait web` would have ended with an error after a minute, and that's what your script should look at.
- **`orchd` died halfway,** and the next one finished the job.

A rollout needs room for one more replica. If the cluster is completely full, the extra one waits for a place, and nothing moves. It's safe, but it's stuck. `status` shows `no room`.

## Break it

Stop a replica without waiting for the doors: in `Step`, replace `case r.Draining && c.drained(id):` by `case r.Draining:`. Rebuild, and run `lab/rollout.py` again. Here are the first two rollouts:

~~~text
-- v1 to v2
took 2.0 s
1000 requests: p50 1.6 ms, p99 2.6 ms, slowest 10.0 ms
    597  v2
    403  v1
-- back to v1, and every request takes a second
took 1.6 s
350 requests: p50 1002.5 ms, p99 1004.2 ms, slowest 1028.3 ms
    262  v1
     50  v2
     38  FAILED: 502 Bad Gateway
~~~

The first rollout looks perfect. Quick requests are so quick that hardly one is ever in progress, and new ones that arrive too late are refused, so the door asks somebody else. You could ship this, test it with `curl`, and be sure that it works.

The second shows the truth: every request that was in progress on a stopped replica is lost. How many you see depends on how long your requests take. **That's why people say "we get a few errors with every deployment" and get used to it.**

Put the condition back.

## Check it

- `go -C control test -race ./...` passes.
- `lab/rollout.py` prints five runs and no line with `FAILED`.
- With the condition in `Step` removed, the run with slow requests loses some. You've put it back.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `orchctl wait` ends with `… is starting` | The new version never answered `/healthz`. Look into the logs of its node: `nodes/lab/*/logs/` |
| A replica is `draining` for half a minute | A request is still in progress there, or a second door says so |
| `no room`, and nothing moves | The cluster is full, and a rollout needs one more place |
| Every rollout takes two seconds longer than here | `orchd` restarts, or a door comes and goes. Both make it wait for a lease |

Next: [Break it at random](06-break-it-at-random.md).
