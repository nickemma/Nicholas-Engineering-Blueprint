# 03 Keep what was asked for

> Container orchestrator capstone · Week 1 · Time: ~7 h · Builds on: 01, 02, [Core 07](../../../../2-core/07-distributed-systems-fundamentals/README.md)

## The problem

You have an agent that runs a list, and a function that picks a node. Something has to hold them together: remember what people asked for, write the lists, and notice when a node dies.

That last word is the hard one. The control plane never sees a node die. It only stops hearing from it. A dead node, a frozen one and a cut cable all sound the same: silence.

## The mental model

Three kinds of facts, with three owners:

| | Example | Who knows it | After a restart of the control plane |
|---|---|---|---|
| **What was asked for** | "web, 4 replicas, this image" | people | It has to be on disk: nobody would tell us again |
| **What we decided** | "web-k3f9ab goes to node a" | the control plane | On disk too, or a restart would move everything |
| **What is** | "web-k3f9ab is ready at 127.0.1.1:20003" | the nodes | We ask again |

Ten times a second, one function compares the three and takes a step. It's the agent's pattern from lesson 01, one floor up.

A node is believed in for two seconds after its last word. That's its **lease**. When it runs out, the replicas on that node are written off, and new ones are made elsewhere:

~~~text
  node a  ──sync──sync──sync──✗
                              │◀── 2 s: maybe it's only slow ──▶│
  control plane                                                 │ write off web-1
                                                                │ make web-7, on node b
  node a comes back:  "I have web-1"  ──▶  "you should have nothing"  ──▶ stops web-1
~~~

For a while, web-1 *and* web-7 may both be running. We can't prevent that: we can't stop something on a machine that we can't reach. What we can do is give the new one another name, so that nobody ever mixes them up. For a web service, one too many does no harm. For something that must never run twice, it's not enough, and Core 07's fencing tokens would have to come in.

## The pattern

**Not knowing isn't the same as knowing that there's nothing.** "Node a has no replicas" and "I haven't heard from node a yet" look the same in a careless program, as an empty list. Nearly every bad idea a control plane can have starts there. You'll meet it four times: in this lesson's `alive`, and in lessons 04, 05 and 06.

## Build it

### Step 1: What has to survive

<!-- file: control/cluster/state.go -->
~~~go
package cluster

import (
	"encoding/json"
	"errors"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
)

// State is what has to survive our own end: what was asked for, and what we've decided.
type State struct {
	Services map[string]Service `json:"services"`
	Replicas map[string]Replica `json:"replicas"`
}

func (s State) copy() State {
	return State{maps.Clone(s.Services), maps.Clone(s.Replicas)}
}

func (s State) equal(other State) bool {
	return maps.Equal(s.Services, other.Services) && maps.Equal(s.Replicas, other.Replicas)
}

// of returns the replicas of one service.
func (s State) of(service string) []Replica {
	var list []Replica
	for _, r := range s.Replicas {
		if r.Service == service {
			list = append(list, r)
		}
	}
	slices.SortFunc(list, byID)
	return list
}

func load(file string) (State, error) {
	s := State{map[string]Service{}, map[string]Replica{}}
	data, err := os.ReadFile(file)
	if errors.Is(err, fs.ErrNotExist) {
		return s, nil
	} else if err != nil {
		return s, err
	}
	return s, json.Unmarshal(data, &s)
}

// save writes a new file and puts it in the place of the old one. Whatever happens in between,
// one of the two is there, and complete.
func (s State) save(file string) error {
	data, err := json.MarshalIndent(s, "", "  ")
	if err != nil {
		return err
	}
	f, err := os.OpenFile(file+".new", os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(data); err != nil {
		return err
	}
	if err := f.Sync(); err != nil {
		return err
	}
	if err := os.Rename(file+".new", file); err != nil {
		return err
	}
	directory, err := os.Open(filepath.Dir(file))
	if err != nil {
		return err
	}
	defer directory.Close()
	return directory.Sync() // the new name has to get to the disk, too
}
~~~

This is the write-sync-rename-sync sequence you know from [Core 05](../../../../2-core/05-rust-for-systems/README.md). One file, written anew for every change, is slow. With a few changes per second at most, that doesn't matter, and there's nothing to repair after a crash.

### Step 2: The step

<!-- file: control/cluster/cluster.go -->
~~~go
// Package cluster keeps what was asked for, compares it with what the nodes report, and decides
// what to do next.
package cluster

import (
	"cmp"
	"crypto/rand"
	"errors"
	"fmt"
	"log"
	"maps"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	"switchyard/control/place"
)

// Lease is how long a node may be silent. After that, we look for new places for its replicas.
const Lease = 2 * time.Second

// Service is what somebody asked for.
type Service struct {
	Name     string `json:"name"`
	Image    string `json:"image"` // by digest, so that every replica runs the same
	Replicas int    `json:"replicas"`
	Port     int    `json:"port"` // where it listens in its container, and answers /healthz
	place.Size
}

var (
	names  = regexp.MustCompile(`^[a-z][a-z0-9-]{0,30}$`)
	images = regexp.MustCompile(`^[a-z0-9][a-z0-9._:/-]*@sha256:[0-9a-f]{64}$`)
)

// Check says what's wrong with it, or nothing.
func (s Service) Check() error {
	switch {
	case !names.MatchString(s.Name):
		return fmt.Errorf("a name has small letters, digits and hyphens, not %q", s.Name)
	case !images.MatchString(s.Image):
		return fmt.Errorf("the image has to be NAME@sha256:DIGEST, not %q", s.Image)
	case s.Replicas < 0 || s.Replicas > 1000:
		return errors.New("between 0 and 1000 replicas")
	case s.Port < 1 || s.Port > 65535:
		return errors.New("a port is between 1 and 65535")
	case s.CPU < 10 || s.Memory < 8:
		return errors.New("a replica needs at least 10 of cpu and 8 of memory")
	}
	return nil
}

// Replica is one container that should exist.
type Replica struct {
	ID      string `json:"id"` // never used again for another one
	Service string `json:"service"`
	Image   string `json:"image"`
	Port    int    `json:"port"`
	place.Size
	Node string `json:"node"` // empty while there's no room for it
}

// Report is what a node says about a replica that it has.
type Report struct {
	ID       string `json:"id"`
	State    string `json:"state"`
	Address  string `json:"address"`
	Restarts int    `json:"restarts"`
	Why      string `json:"why"`
	place.Size
}

// node is what we know about one. None of it is saved: the nodes tell us again.
type node struct {
	size    place.Size
	reports map[string]Report
	seen    time.Time
}

// Cluster is all of it. Its methods may be called at the same time.
type Cluster struct {
	mu       sync.Mutex
	saved    State
	file     string
	nodes    map[string]*node
	start    time.Time
	now      func() time.Time
	strategy place.Strategy
}

// Open reads the file, if there is one.
func Open(file string, strategy place.Strategy, now func() time.Time) (*Cluster, error) {
	saved, err := load(file)
	if err != nil {
		return nil, err
	}
	return &Cluster{
		saved: saved, file: file, nodes: map[string]*node{}, start: now(), now: now, strategy: strategy,
	}, nil
}

// Apply asks for a service, or for a change to one.
func (c *Cluster) Apply(s Service) error {
	if err := s.Check(); err != nil {
		return err
	}
	return c.change(func(next *State) { next.Services[s.Name] = s })
}

// Delete takes back what was asked for. The replicas go with the next step.
func (c *Cluster) Delete(name string) error {
	return c.change(func(next *State) { delete(next.Services, name) })
}

// change works on a copy. It only counts once it's on the disk.
func (c *Cluster) change(f func(next *State)) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	next := c.saved.copy()
	f(&next)
	if next.equal(c.saved) {
		return nil
	}
	if err := next.save(c.file); err != nil {
		return err
	}
	c.saved = next
	return nil
}

// Sync is a node saying how it is. It gets the list of what it should run.
func (c *Cluster) Sync(name string, size place.Size, reports []Report) []Replica {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := &node{size: size, reports: map[string]Report{}, seen: c.now()}
	for _, r := range reports {
		n.reports[r.ID] = r
	}
	c.nodes[name] = n
	list := []Replica{}
	for _, r := range c.saved.Replicas {
		if r.Node == name {
			list = append(list, r)
		}
	}
	slices.SortFunc(list, byID)
	return list
}

func byID(a, b Replica) int { return cmp.Compare(a.ID, b.ID) }

// alive says whether we still believe in a node. After our own start we haven't heard from
// anybody yet, and that says something about us, not about them.
func (c *Cluster) alive(name string) bool {
	seen := c.start
	if n := c.nodes[name]; n != nil {
		seen = n.seen
	}
	return c.now().Sub(seen) < Lease
}

// Step compares what should be with what is, and brings them closer. It doesn't remember what it
// did before, so it doesn't matter how often it's called, or what it has missed.
func (c *Cluster) Step() error {
	return c.change(func(next *State) {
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

func b2i(b bool) int {
	if b {
		return 1
	}
	return 0
}

// report returns what we last heard about a replica, unless it's from a node that has gone silent.
func (c *Cluster) report(r Replica) (Report, bool) {
	if r.Node == "" || c.nodes[r.Node] == nil || !c.alive(r.Node) {
		return Report{}, false
	}
	report, ok := c.nodes[r.Node].reports[r.ID]
	return report, ok
}

func (c *Cluster) ready(r Replica) bool {
	report, ok := c.report(r)
	return ok && report.State == "ready"
}

// placeAll finds a node for every replica that has none.
func (c *Cluster) placeAll(next *State) {
	var names []string
	for name := range c.nodes {
		if c.alive(name) {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	for _, r := range slices.SortedFunc(maps.Values(next.Replicas), byID) {
		if r.Node != "" {
			continue
		}
		nodes := make([]place.Node, len(names))
		for i, name := range names {
			nodes[i] = c.room(next, name, r.Service)
		}
		if i, ok := place.Choose(nodes, r.Size, c.strategy); ok {
			r.Node = names[i]
			next.Replicas[r.ID] = r
			log.Printf("%s goes to node %s", r.ID, r.Node)
		}
	}
}

// room adds up what a node has: all that we gave it, and all that it still reports. A container
// that we've told it to stop takes up its room until it's gone.
func (c *Cluster) room(next *State, name, service string) place.Node {
	n := place.Node{Total: c.nodes[name].size}
	for _, r := range next.Replicas {
		if r.Node == name {
			n.Used = n.Used.Plus(r.Size)
			n.Same += b2i(r.Service == service)
		}
	}
	for id, report := range c.nodes[name].reports {
		if _, ours := next.Replicas[id]; !ours {
			n.Used = n.Used.Plus(report.Size)
		}
	}
	return n
}
~~~

Read `Step` again and look for what isn't there. There's no "when a node dies, then…". It looks at every replica and asks whether it still makes sense, and then it looks at every service and asks whether it has enough. It would work just as well if it were only called once an hour.

- **`change` works on a copy,** and the copy only counts once it's on the disk. If the disk is full, nothing changes, and everything that runs keeps running.
- **`start` in `alive`.** After its own start, the control plane hasn't heard from anybody. That says something about the control plane, not about the nodes. So it waits for one lease before it calls anybody silent.
- **`room` counts what we gave a node *and* what it still reports.** A replica we've told to stop takes up its memory until it's gone. If we forgot that, the new one might be started beside the old one, and the node's limit would kill one of them.
- **The image must have a digest.** A tag can mean something else tomorrow, and then a restart would quietly run another version.

What `status` shows:

<!-- file: control/cluster/status.go -->
~~~go
package cluster

import (
	"maps"
	"slices"
	"time"

	"switchyard/control/place"
)

// Status is what `orchctl status` shows.
type Status struct {
	Services []ServiceStatus `json:"services"`
	Nodes    []NodeStatus    `json:"nodes"`
}

type ServiceStatus struct {
	Service
	Ready int             `json:"ready"`
	All   []ReplicaStatus `json:"all"`
}

type ReplicaStatus struct {
	Replica
	Report Report `json:"report"`
}

type NodeStatus struct {
	Name   string     `json:"name"`
	Total  place.Size `json:"total"`
	Used   place.Size `json:"used"`
	Silent float64    `json:"silent"` // seconds
	Alive  bool       `json:"alive"`
}

func (c *Cluster) Status() Status {
	c.mu.Lock()
	defer c.mu.Unlock()
	status := Status{Services: []ServiceStatus{}, Nodes: []NodeStatus{}}
	for _, name := range slices.Sorted(maps.Keys(c.saved.Services)) {
		s := ServiceStatus{Service: c.saved.Services[name], All: []ReplicaStatus{}}
		for _, r := range c.saved.of(name) {
			report, ok := c.report(r)
			switch {
			case r.Node == "":
				report.State = "no room"
			case !ok:
				report.State = "sent" // the node hasn't said anything about it yet
			}
			s.Ready += b2i(report.State == "ready")
			s.All = append(s.All, ReplicaStatus{r, report})
		}
		status.Services = append(status.Services, s)
	}
	for _, name := range slices.Sorted(maps.Keys(c.nodes)) {
		status.Nodes = append(status.Nodes, NodeStatus{
			Name:   name,
			Total:  c.nodes[name].size,
			Used:   c.room(&c.saved, name, "").Used,
			Silent: c.now().Sub(c.nodes[name].seen).Round(time.Millisecond).Seconds(),
			Alive:  c.alive(name),
		})
	}
	return status
}
~~~

### Step 3: A world to test it in

Tests with real nodes and real seconds would be slow, and would fail now and then for no reason. So the tests have a clock that we move by hand and nodes that are maps:

<!-- file: control/cluster/cluster_test.go -->
~~~go
package cluster

import (
	"maps"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"switchyard/control/place"
)

const digest = "@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

var web = Service{Name: "web", Image: "web" + digest, Replicas: 3, Port: 8080, Size: place.Size{CPU: 200, Memory: 100}}

// world is a cluster with made-up nodes and a clock that we move by hand.
type world struct {
	*testing.T
	*Cluster
	clock time.Time
	file  string
	nodes map[string]map[string]string // node -> replica -> state
	stuck bool                         // nothing ever gets ready, or stops
}

func newWorld(t *testing.T, names ...string) *world {
	w := &world{T: t, clock: time.Unix(0, 0), nodes: map[string]map[string]string{}}
	w.file = filepath.Join(t.TempDir(), "state.json")
	for _, name := range names {
		w.nodes[name] = map[string]string{}
	}
	w.restart()
	return w
}

// restart ends the control plane and starts it again. The nodes don't notice.
func (w *world) restart() {
	c, err := Open(w.file, place.Pack, func() time.Time { return w.clock })
	if err != nil {
		w.Fatal(err)
	}
	w.Cluster = c
}

func (w *world) apply(s Service) {
	w.Helper()
	if err := w.Apply(s); err != nil {
		w.Fatal(err)
	}
}

// tick is 100 ms in which every node syncs once.
func (w *world) tick() {
	w.clock = w.clock.Add(100 * time.Millisecond)
	for name, has := range w.nodes {
		var reports []Report
		var used place.Size
		for id, state := range has {
			reports = append(reports, Report{ID: id, State: state, Address: name + "/" + id, Size: web.Size})
			used = used.Plus(web.Size)
		}
		size := place.Size{CPU: 1000, Memory: 1000}
		if !used.Fits(size) {
			w.Fatalf("node %s has %d replicas, and they don't fit", name, len(has))
		}
		wanted := map[string]bool{}
		for _, r := range w.Sync(name, size, reports) {
			wanted[r.ID] = true
			switch {
			case has[r.ID] == "":
				has[r.ID] = "starting"
			case has[r.ID] == "starting" && !w.stuck:
				has[r.ID] = "ready"
			}
		}
		for id, state := range has {
			if !wanted[id] && state == "stopping" && !w.stuck {
				delete(has, id)
			} else if !wanted[id] {
				has[id] = "stopping"
			}
		}
	}
	if err := w.Step(); err != nil {
		w.Fatal(err)
	}
}

func (w *world) ticks(n int) {
	for range n {
		w.tick()
	}
}

// running returns the replicas that nodes have, without those that are stopping.
func (w *world) running() []string {
	var ids []string
	for _, has := range w.nodes {
		for id, state := range has {
			if state != "stopping" {
				ids = append(ids, id)
			}
		}
	}
	slices.Sort(ids)
	return ids
}

func (w *world) want(n int) []string {
	w.Helper()
	ids := w.running()
	if len(ids) != n {
		w.Fatalf("%d replicas are running, want %d: %v", len(ids), n, w.nodes)
	}
	return ids
}

func TestItRunsWhatWasAskedFor(t *testing.T) {
	w := newWorld(t, "a", "b", "c")
	w.apply(web)
	w.ticks(5)
	w.want(3)
	for name, has := range w.nodes {
		if len(has) != 1 {
			t.Errorf("node %s has %d of the three", name, len(has))
		}
	}
	less := web
	less.Replicas = 1
	w.apply(less)
	w.ticks(5)
	w.want(1)
	if err := w.Delete("web"); err != nil {
		t.Fatal(err)
	}
	w.ticks(5)
	w.want(0)
}

func TestASilentNodeIsReplaced(t *testing.T) {
	w := newWorld(t, "a", "b", "c")
	w.apply(web)
	w.ticks(5)
	before := w.want(3)
	silent := w.nodes["a"]
	delete(w.nodes, "a")
	w.ticks(15) // 1.5 s aren't enough
	if now := w.want(2); !slices.Contains(before, now[0]) {
		t.Fatal("replicas moved after a short silence")
	}
	w.ticks(10)
	now := w.want(3)
	for id := range silent {
		if slices.Contains(now, id) {
			t.Fatalf("%s runs twice, if a is alive after all", id)
		}
	}
	// It is. What it still has must go, and until then it's too many.
	w.nodes["a"] = silent
	w.ticks(5)
	if again := w.want(3); !slices.Equal(now, again) {
		t.Fatalf("when a came back, %v became %v", now, again)
	}
}

func TestOurOwnRestartIsNoReasonToMoveAnything(t *testing.T) {
	w := newWorld(t, "a", "b", "c")
	w.apply(web)
	w.ticks(5)
	before := w.want(3)
	w.clock = w.clock.Add(time.Hour)
	w.restart()
	if err := w.Step(); err != nil { // before any node has said a word
		t.Fatal(err)
	}
	w.ticks(30)
	if now := w.want(3); !slices.Equal(before, now) {
		t.Fatalf("a restart moved everything: %v became %v", before, now)
	}
}

func TestRoomIsTakenUntilTheContainerIsGone(t *testing.T) {
	w := newWorld(t, "a")
	full := web
	full.Replicas = 5 // all that fits: 1000 of cpu
	w.apply(full)
	w.ticks(5)
	w.want(5)
	w.stuck = true // they take their time to stop
	if err := w.Delete("web"); err != nil {
		t.Fatal(err)
	}
	full.Name = "shop"
	w.apply(full)
	w.ticks(10) // tick fails if there's ever too much on a node
	w.want(0)
	w.stuck = false
	w.ticks(10)
	w.want(5)
}

func TestWhatDoesNotFitWaits(t *testing.T) {
	w := newWorld(t, "a")
	many := web
	many.Replicas = 7
	w.apply(many)
	w.ticks(5)
	w.want(5)
	status := w.Status().Services[0]
	var waiting int
	for _, r := range status.All {
		waiting += b2i(r.Report.State == "no room")
	}
	if status.Ready != 5 || waiting != 2 {
		t.Fatalf("%d ready and %d waiting for room, want 5 and 2", status.Ready, waiting)
	}
	w.nodes["b"] = map[string]string{}
	w.ticks(5)
	w.want(7)
}

func TestNothingHappensThatIsNotSaved(t *testing.T) {
	w := newWorld(t, "a")
	w.file = filepath.Join(t.TempDir(), "no", "such", "directory", "state.json")
	w.restart()
	if err := w.Apply(web); err == nil {
		t.Fatal("it said yes, and nothing is on the disk")
	}
	w.ticks(5)
	w.want(0)
}

func TestWhatIsRefused(t *testing.T) {
	w := newWorld(t, "a")
	for what, change := range map[string]func(*Service){
		"a tag":             func(s *Service) { s.Image = "web:v1" },
		"a directory":       func(s *Service) { s.Image = "/" + digest },
		"an option":         func(s *Service) { s.Image = "--volume" + digest },
		"a strange name":    func(s *Service) { s.Name = "../web" },
		"no port":           func(s *Service) { s.Port = 0 },
		"a negative number": func(s *Service) { s.CPU = -100 },
	} {
		s := web
		change(&s)
		if w.Apply(s) == nil {
			t.Errorf("%s was accepted: %+v", what, s)
		}
	}
	if n := len(slices.Collect(maps.Keys(w.saved.Services))); n != 0 {
		t.Errorf("%d services were kept", n)
	}
	if !strings.Contains(w.Apply(Service{Name: "web"}).Error(), "DIGEST") {
		t.Error("the message doesn't say what an image has to look like")
	}
}
~~~

One `tick` is a tenth of a second, in no time. And look at what `tick` does by the way: it checks on *every* tick of *every* test that no node has more than fits. A rule that must always hold belongs in the world, not in one test.

### Step 4: Let others in

<!-- file: control/api/api.go -->
~~~go
// Package api is how agents and people talk to the cluster.
package api

import (
	"crypto/subtle"
	"encoding/json"
	"net/http"

	"switchyard/control/cluster"
	"switchyard/control/place"
)

// Hello is what a node sends.
type Hello struct {
	Size     place.Size       `json:"size"`
	Replicas []cluster.Report `json:"replicas"`
}

// New serves the cluster to those who have the token.
func New(c *cluster.Cluster, token string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /nodes/{name}/sync", func(w http.ResponseWriter, r *http.Request) {
		var hello Hello
		if read(w, r, &hello) {
			write(w, c.Sync(r.PathValue("name"), hello.Size, hello.Replicas))
		}
	})
	mux.HandleFunc("PUT /services/{name}", func(w http.ResponseWriter, r *http.Request) {
		var s cluster.Service
		if !read(w, r, &s) {
			return
		}
		s.Name = r.PathValue("name")
		if err := s.Check(); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		answer(w, c.Apply(s))
	})
	mux.HandleFunc("DELETE /services/{name}", func(w http.ResponseWriter, r *http.Request) {
		answer(w, c.Delete(r.PathValue("name")))
	})
	mux.HandleFunc("GET /status", func(w http.ResponseWriter, r *http.Request) { write(w, c.Status()) })

	// Who may talk to us may run programs on every node. "Only from this machine" isn't enough:
	// other users are on this machine, and so is your browser.
	want := []byte("Bearer " + token)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if subtle.ConstantTimeCompare([]byte(r.Header.Get("Authorization")), want) != 1 {
			http.Error(w, "wrong token", http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func read(w http.ResponseWriter, r *http.Request, into any) bool {
	err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<20)).Decode(into)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
	}
	return err == nil
}

func write(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}

func answer(w http.ResponseWriter, err error) {
	if err != nil {
		http.Error(w, err.Error(), http.StatusInternalServerError)
		return
	}
	write(w, "ok")
}
~~~

**The token.** Whoever may talk to `orchd` can run any program on every node. "It only listens on this machine" isn't protection enough: every user of the machine can connect, and so can a web page in your browser. A shared word isn't much either. It doesn't tell nodes from people, and it travels in the clear. On a real network you'd want TLS with a certificate for each node, as in [Cloud 03](../../03-proxy-control-plane/README.md).

<!-- file: control/api/client.go -->
~~~go
package api

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// Client talks to orchd.
type Client struct {
	url, token string
	http       http.Client
}

// NewClient reads the token from a file.
func NewClient(url, tokenFile string) (*Client, error) {
	token, err := os.ReadFile(tokenFile)
	if err != nil {
		return nil, err
	}
	return &Client{url, strings.TrimSpace(string(token)), http.Client{Timeout: 2 * time.Second}}, nil
}

// Call sends one value and receives another. Either can be nil.
func (c *Client) Call(method, path string, body, into any) error {
	data, err := json.Marshal(body)
	if err != nil {
		return err
	}
	request, err := http.NewRequest(method, c.url+path, bytes.NewReader(data))
	if err != nil {
		return err
	}
	request.Header.Set("Authorization", "Bearer "+c.token)
	response, err := c.http.Do(request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		why, _ := io.ReadAll(io.LimitReader(response.Body, 1000))
		return fmt.Errorf("%s: %s", response.Status, strings.TrimSpace(string(why)))
	}
	if into == nil {
		return nil
	}
	return json.NewDecoder(response.Body).Decode(into)
}
~~~

<!-- file: control/cmd/orchd/main.go -->
~~~go
// orchd is the control plane: it knows what should run, and tells the nodes.
package main

import (
	"flag"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"switchyard/control/api"
	"switchyard/control/cluster"
	"switchyard/control/place"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:7000", "where agents and orchctl reach us")
	state := flag.String("state", "state.json", "the file that survives a restart")
	tokenFile := flag.String("token", "token", "a file with the word that everybody has to know")
	strategy := flag.String("strategy", "pack", "first, spread, pack or even")
	flag.Parse()

	token, err := os.ReadFile(*tokenFile)
	if err != nil || len(strings.TrimSpace(string(token))) < 16 {
		log.Fatalf("the token has to be in %s, with at least 16 characters (%v)", *tokenFile, err)
	}
	how, ok := place.Strategies[*strategy]
	if !ok {
		log.Fatalf("there's no strategy called %q", *strategy)
	}
	c, err := cluster.Open(*state, how, time.Now)
	if err != nil {
		log.Fatal(err)
	}
	go func() {
		for range time.Tick(100 * time.Millisecond) {
			if err := c.Step(); err != nil {
				log.Printf("nothing changes until this works: %v", err)
			}
		}
	}()
	log.Printf("listening on %s", *listen)
	server := &http.Server{
		Addr:              *listen,
		Handler:           api.New(c, strings.TrimSpace(string(token))),
		ReadHeaderTimeout: 2 * time.Second,
	}
	log.Fatal(server.ListenAndServe())
}
~~~

And the program for people. `apply` asks the registry once what a tag means today, and from then on only the digest counts:

<!-- file: control/cmd/orchctl/main.go -->
~~~go
// orchctl is for people.
//
//	orchctl apply FILE.json | delete SERVICE | status
//
// It needs ORCH_URL and ORCH_TOKEN (a file), and RB for apply.
package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"

	"switchyard/control/api"
	"switchyard/control/cluster"
)

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "orchctl:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	orchd, err := api.NewClient(os.Getenv("ORCH_URL"), os.Getenv("ORCH_TOKEN"))
	if err != nil {
		return err
	}
	switch {
	case len(args) == 2 && args[0] == "apply":
		return apply(orchd, args[1])
	case len(args) == 2 && args[0] == "delete":
		return orchd.Call("DELETE", "/services/"+args[1], nil, nil)
	case len(args) == 1 && args[0] == "status":
		var status cluster.Status
		if err := orchd.Call("GET", "/status", nil, &status); err != nil {
			return err
		}
		show(status)
		return nil
	}
	return errors.New("usage: orchctl apply FILE.json | delete SERVICE | status")
}

func apply(orchd *api.Client, file string) error {
	data, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	var s cluster.Service
	if err := json.Unmarshal(data, &s); err != nil {
		return fmt.Errorf("%s: %w", file, err)
	}
	if s.Image, err = pin(s.Image); err != nil {
		return err
	}
	if err := orchd.Call("PUT", "/services/"+s.Name, s, nil); err != nil {
		return err
	}
	fmt.Println(s.Name, "runs", s.Image)
	return nil
}

// pin asks the registry once what a tag means today. From here on, only the digest counts. rb does
// it for us, and so we also know that the image is there and that it's for this kind of machine.
func pin(image string) (string, error) {
	if strings.Contains(image, "@") {
		return image, nil
	}
	pull := exec.Command(os.Getenv("RB"), "pull", image)
	var said bytes.Buffer
	pull.Stderr = &said
	if err := pull.Run(); err != nil {
		return "", fmt.Errorf("%s (%w)", strings.TrimSpace(said.String()), err)
	}
	for line := range strings.Lines(said.String()) {
		if digest := strings.TrimSpace(line); strings.HasPrefix(digest, "sha256:") {
			if tag := strings.LastIndex(image, ":"); tag > strings.LastIndex(image, "/") {
				image = image[:tag]
			}
			return image + "@" + digest, nil
		}
	}
	return "", errors.New("rb pull didn't say which digest it is")
}

func show(status cluster.Status) {
	for _, s := range status.Services {
		fmt.Printf("%s  %d of %d ready  %s\n", s.Name, s.Ready, s.Replicas, short(s.Image))
		for _, r := range s.All {
			fmt.Printf("  %-11s %s  %-2s %-9s %-16s %s\n",
				r.ID, short(r.Image), r.Node, r.Report.State, r.Report.Address, history(r.Report))
		}
	}
	for _, n := range status.Nodes {
		state := "ok"
		if !n.Alive {
			state = fmt.Sprintf("silent for %.0f s", n.Silent)
		}
		fmt.Printf("node %-4s cpu %4d of %4d  memory %4d of %4d  %s\n",
			n.Name, n.Used.CPU, n.Total.CPU, n.Used.Memory, n.Total.Memory, state)
	}
}

func short(image string) string {
	_, digest, _ := strings.Cut(image, "@sha256:")
	return fmt.Sprintf("%.8s", digest)
}

func history(r cluster.Report) string {
	if r.Restarts == 0 {
		return ""
	}
	return fmt.Sprintf("restarts %d: %s", r.Restarts, r.Why)
}
~~~

~~~bash
go -C control vet ./... && go -C control test -race ./...
~~~

<!-- run: test -z "$(gofmt -l control)" && go -C control vet ./... && go -C control test -race ./... -->

### Step 5: The agent asks

The list no longer comes from a file:

<!-- edit: agent/src/main.rs -->
~~~rust
use agent::node::{Node, Place, fence};
use agent::replica::Wanted;
~~~

Replace it with:

~~~rust
use agent::node::{Node, Place, fence};
use agent::replica::{Report, Wanted};
use serde::Serialize;
~~~

<!-- edit: agent/src/main.rs -->
~~~rust
    let data = Path::new(get("data")?);
    let mut node = Node::new(Place::new(get("rb")?.as_ref(), address, data, Some(group)))?;

    let mut said = vec![];
    loop {
        // A list that we can't read is no reason to stop anything.
        match read(get("list")?) {
            Ok(wanted) => node.apply(&wanted),
            Err(e) => eprintln!("agent: {e}"),
        }
        let reports = node.reports();
        for r in reports.iter().filter(|r| !said.contains(*r)) {
~~~

Replace it with:

~~~rust
    let data = Path::new(get("data")?);
    let control = Control::new(get("control")?, name, get("token")?)?;
    // Our own programs live in the node as well. An eighth is for them.
    let size = Size {
        cpu,
        memory: memory - memory / 8,
    };
    let mut node = Node::new(Place::new(get("rb")?.as_ref(), address, data, Some(group)))?;

    let mut said = vec![];
    let mut alone = false;
    loop {
        let reports = node.reports();
        // Without an answer, the last list still counts. Being alone is no reason to stop anything.
        match control.sync(&size, &reports) {
            Ok(wanted) => {
                node.apply(&wanted);
                alone = false;
            }
            Err(e) if !alone => {
                eprintln!("agent: no control plane: {e}");
                alone = true;
            }
            Err(_) => {}
        }
        for r in reports.iter().filter(|r| !said.contains(*r)) {
~~~

<!-- edit: agent/src/main.rs -->
~~~rust

fn read(list: &str) -> io::Result<Vec<Wanted>> {
    Ok(serde_json::from_slice(&fs::read(list)?)?)
}
~~~

Replace it with:

~~~rust

#[derive(Serialize)]
struct Size {
    cpu: u32,
    memory: u64,
}

#[derive(Serialize)]
struct Hello<'a> {
    size: &'a Size,
    replicas: &'a [Report],
}

struct Control {
    http: ureq::Agent,
    url: String,
    token: String,
}

impl Control {
    fn new(url: &str, name: &str, token: &str) -> io::Result<Control> {
        let http = ureq::Agent::config_builder()
            .timeout_global(Some(Duration::from_secs(1)))
            .build()
            .new_agent();
        Ok(Control {
            http,
            url: format!("{url}/nodes/{name}/sync"),
            token: format!("Bearer {}", fs::read_to_string(token)?.trim()),
        })
    }

    /// Says what we have, and hears what we should have.
    fn sync(&self, size: &Size, replicas: &[Report]) -> io::Result<Vec<Wanted>> {
        let hello = serde_json::to_vec(&Hello { size, replicas })?;
        let answer = self
            .http
            .post(&self.url)
            .header("Authorization", &self.token);
        let mut answer = answer.send(&hello).map_err(io::Error::other)?;
        let answer = answer.body_mut().read_to_vec().map_err(io::Error::other)?;
        Ok(serde_json::from_slice(&answer)?)
    }
}
~~~

- **Without an answer, the last list still counts.** If the agents stopped everything when they couldn't reach the control plane, then one restart of `orchd` would take the whole service down.
- **It doesn't offer all of its memory.** `rb`, the network helper and the agent itself live in the node's group too, at about 6 MB for each replica. An eighth is kept back for them. Without that, a node full of replicas runs out of memory although no replica did anything wrong.

<!-- run: cargo clippy --quiet --manifest-path agent/Cargo.toml --all-targets -- -D warnings && cargo fmt --check --manifest-path agent/Cargo.toml -->

### Step 6: A whole cluster

<!-- file: lab/build.sh -->
~~~sh
#!/bin/sh
# Builds everything that the lab runs.
set -eu
cd "$(dirname "$0")/.."
cargo build --locked --quiet --release --manifest-path runbox/Cargo.toml
cargo build --locked --quiet --release --manifest-path agent/Cargo.toml
mkdir -p bin
go -C control build -o ../bin/ ./cmd/...
# Three versions of the service. The third one never says that it's well.
for version in v1 v2 v3; do
    flags="-s -w -X main.version=$version"
    [ $version = v3 ] && flags="$flags -X main.sick=yes"
    CGO_ENABLED=0 go -C web build -ldflags "$flags" -o ../bin/$version/web .
done
~~~

<!-- file: lab/cluster.py -->
~~~python
"""A whole cluster on this machine. Needs lab/build.sh first, and a cgroup of its own:

    lab/scope.sh python3 lab/cluster.py EMPTY_DIR [NODES]

It runs until Ctrl-C. In another terminal, `. EMPTY_DIR/env` sets up orchctl.
"""

import json
import os
import secrets
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.request
from collections.abc import Callable
from pathlib import Path

HERE = Path(__file__).resolve().parent.parent
RB = HERE / "runbox/target/release/rb"
AGENT = HERE / "agent/target/release/agent"
BIN = HERE / "bin"
CPU, MEMORY = 1000, 512  # of each node: one processor, 512 MB


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait(what: str, check: Callable[[], object], seconds: float = 20) -> object:
    """Asks again and again until the answer isn't false."""
    end = time.monotonic() + seconds
    while not (answer := check()):
        if time.monotonic() > end:
            raise SystemExit(f"FAILED: waited {seconds} s for: {what}")
        time.sleep(0.05)
    return answer


class Cluster:
    def __init__(self, root: Path, nodes: int = 3, ports: tuple[int, ...] = ()) -> None:
        self.root = root.resolve()
        self.root.mkdir(parents=True)
        self.groups = Path(os.environ["RB_CGROUP"])  # from lab/scope.sh
        self.control, self.registry = ports or (free_port(), free_port())
        self.nodes = [chr(ord("a") + i) for i in range(nodes)]
        self.processes: dict[str, subprocess.Popen] = {}
        self.token = secrets.token_hex(16)
        (self.root / "token").touch(0o600)
        (self.root / "token").write_text(self.token)
        for version in ("v1", "v2", "v3"):
            program = BIN / version / "web"
            args = ["pack", self.root / "images", f"web:{version}", program]
            self.python("registry.py", *args, capture_output=True)
        self.env = {
            "ORCH_URL": f"http://127.0.0.1:{self.control}",
            "ORCH_TOKEN": str(self.root / "token"),
            "RB": str(RB),
            "RB_STORE": str(self.root / "store"),
            "RB_CGROUP": str(self.groups),
            "REGISTRY": f"127.0.0.1:{self.registry}",
        }
        lines = [f"export {name}={value}" for name, value in self.env.items()]
        (self.root / "env").write_text("\n".join([*lines, f'export PATH="{BIN}:$PATH"', ""]))
        self.start("registry")
        self.start("orchd")
        for port in (self.registry, self.control):
            wait(f"port {port}", lambda port=port: _listens(port))
        for node in self.nodes:
            self.start(node)
        wait("all nodes", lambda: len(self.status()["nodes"]) == nodes)

    def python(self, script: str, *args: object, **options: object) -> None:
        command = [sys.executable, "-B", HERE / "lab" / script, *args]
        subprocess.run([str(a) for a in command], check=True, **options)

    def command(self, name: str) -> list[object]:
        token = ["-token", self.root / "token"]
        match name:
            case "registry":
                script = HERE / "lab/registry.py"
                return [sys.executable, "-B", script, "serve", self.root / "images", self.registry]
            case "orchd":
                listen = f"127.0.0.1:{self.control}"
                return [BIN / "orchd", "-listen", listen, "-state", self.root / "state.json", *token]
        # A node of one processor has to sit on one. A quota on all of them isn't the same.
        here = sorted(os.sched_getaffinity(0), reverse=True)
        processor = here[self.nodes.index(name) % len(here)]
        return [
            *("taskset", "-c", processor, AGENT, "--name", name, "--cpu", CPU, "--memory", MEMORY),
            *("--address", f"127.0.1.{1 + self.nodes.index(name)}", "--data", self.root / name),
            *("--rb", RB, "--control", self.env["ORCH_URL"], "--token", self.root / "token"),
        ]

    def start(self, name: str) -> None:
        with (self.root / f"{name}.log").open("a") as log:
            command = [str(a) for a in self.command(name)]
            # A group of its own, so that Ctrl-C reaches only us.
            self.processes[name] = subprocess.Popen(
                command, stdout=log, stderr=log, env=os.environ | self.env, process_group=0
            )

    def kill(self, name: str) -> None:
        """Like pulling the plug: a node goes with everything on it."""
        if name in self.nodes:
            (self.groups / name / "cgroup.kill").write_text("1")
        else:
            self.processes[name].kill()
        self.processes.pop(name).wait()

    def freeze(self, name: str, frozen: bool = True) -> None:
        """Everything on a node stands still, and knows nothing about it afterwards."""
        (self.groups / name / "cgroup.freeze").write_text("01"[frozen])

    def stop(self) -> None:
        for name in [n for n in self.nodes if n in self.processes]:
            self.freeze(name, False)
            self.kill(name)
        for process in self.processes.values():
            process.send_signal(signal.SIGTERM)
            process.wait()
        for name in self.nodes:  # empty now, and nobody else will remove them
            for group in [*(self.groups / name).glob("*/"), self.groups / name]:
                wait(f"{group} to be empty", lambda g=group: _remove(g))

    def ctl(self, *args: str) -> str:
        command = [str(BIN / "orchctl"), *args]
        done = subprocess.run(command, env=os.environ | self.env, capture_output=True, text=True)
        if done.returncode:
            raise SystemExit(f"FAILED: orchctl {' '.join(args)}: {done.stderr}")
        return done.stdout

    def apply(
        self, version: str, replicas: int, cpu: int = 100, memory: int = 64, name: str = "web"
    ) -> None:
        service = {
            "name": name, "image": f"127.0.0.1:{self.registry}/web:{version}",
            "replicas": replicas, "port": 8080, "cpu": cpu, "memory": memory,
        }
        (self.root / f"{name}.json").write_text(json.dumps(service))
        self.ctl("apply", str(self.root / f"{name}.json"))

    def status(self) -> dict:
        url = f"{self.env['ORCH_URL']}/status"
        request = urllib.request.Request(url, headers={"Authorization": f"Bearer {self.token}"})
        try:
            with urllib.request.urlopen(request, timeout=2) as answer:
                return json.load(answer)
        except OSError:
            return {"services": [], "nodes": []}

    def replicas(self, service: str = "web") -> list[dict]:
        return [r for s in self.status()["services"] if s["name"] == service for r in s["all"]]

    def ready(self, n: int) -> list[dict]:
        """The replicas, once there are exactly n and all are ready."""

        def check() -> object:
            all_of_them = self.replicas()
            good = [r for r in all_of_them if r["report"]["state"] == "ready"]
            return len(good) == len(all_of_them) == n and good

        return wait(f"{n} ready replicas", check)


def remove(root: Path) -> None:
    """Deletes a lab's directory. overlayfs leaves some in it that not even we may open."""
    if root.exists():
        subprocess.run(["chmod", "-R", "u+rwX", root], check=True)
        shutil.rmtree(root)


def _listens(port: int) -> bool:
    with socket.socket() as s:
        return s.connect_ex(("127.0.0.1", port)) == 0


def _remove(group: Path) -> bool:
    try:
        group.rmdir()
    except FileNotFoundError:
        return True
    except OSError:
        return False
    return True


if __name__ == "__main__":
    if "RB_CGROUP" not in os.environ or len(sys.argv) < 2:
        sys.exit(__doc__)
    lab = Cluster(Path(sys.argv[1]), int((sys.argv + ["3"])[2]), ports=(7000, 5001))
    print(f"ready. In another terminal: . {sys.argv[1]}/env")
    try:
        signal.pause()
    except KeyboardInterrupt:
        lab.stop()
~~~

~~~bash
chmod +x lab/build.sh && lab/build.sh
lab/scope.sh python3 lab/cluster.py nodes/lab
~~~

<!-- run: chmod +x lab/build.sh && lab/build.sh && python3 -m py_compile lab/cluster.py && rm -rf lab/__pycache__ -->

In a second terminal, ask for four replicas:

~~~bash
. nodes/lab/env
cat > web.json <<END
{"name": "web", "image": "$REGISTRY/web:v1", "replicas": 4, "port": 8080, "cpu": 100, "memory": 64}
END
~~~

~~~text
$ orchctl apply web.json; sleep 1; orchctl status
web runs 127.0.0.1:5001/web@sha256:7e0d9d66cb1344c76a4220729efc5c1ef7dbad9943ef0e33acd0b32e38dab4d5
web  4 of 4 ready  7e0d9d66
  web-bs7xgu  7e0d9d66  a  ready     127.0.1.1:20000  
  web-gq6vby  7e0d9d66  b  ready     127.0.1.2:20000  
  web-iunikj  7e0d9d66  c  ready     127.0.1.3:20000  
  web-qzvskx  7e0d9d66  a  ready     127.0.1.1:20001  
node a    cpu  200 of 1000  memory  128 of  448  ok
node b    cpu  100 of 1000  memory   64 of  448  ok
node c    cpu  100 of 1000  memory   64 of  448  ok
~~~

Four replicas, and three nodes: they keep apart as long as they can.

Now pull the plug of node a. `cgroup.kill` ends everything in the group at once, the agent and its containers, and nobody gets to say goodbye:

~~~text
$ echo 1 > $RB_CGROUP/a/cgroup.kill; sleep 1; orchctl status
web  4 of 4 ready  7e0d9d66
  web-bs7xgu  7e0d9d66  a  ready     127.0.1.1:20000  
  web-gq6vby  7e0d9d66  b  ready     127.0.1.2:20000  
  web-iunikj  7e0d9d66  c  ready     127.0.1.3:20000  
  web-qzvskx  7e0d9d66  a  ready     127.0.1.1:20001  
node a    cpu  200 of 1000  memory  128 of  448  ok
node b    cpu  100 of 1000  memory   64 of  448  ok
node c    cpu  100 of 1000  memory   64 of  448  ok
$ sleep 2; orchctl status
web  4 of 4 ready  7e0d9d66
  web-5elvkf  7e0d9d66  b  ready     127.0.1.2:20001  
  web-gq6vby  7e0d9d66  b  ready     127.0.1.2:20000  
  web-iunikj  7e0d9d66  c  ready     127.0.1.3:20000  
  web-zdsgup  7e0d9d66  c  ready     127.0.1.3:20001  
node a    cpu  200 of 1000  memory  128 of  448  silent for 3 s
node b    cpu  200 of 1000  memory  128 of  448  ok
node c    cpu  200 of 1000  memory  128 of  448  ok
~~~

After one second nothing has changed, and the control plane still believes in a node that's gone. That's the price of the lease. After three, everything is ready elsewhere, under new names.

Try a few more things. Look at `nodes/lab/state.json`. Leave out the token: `curl $ORCH_URL/status`. Freeze a node with `echo 1 > $RB_CGROUP/b/cgroup.freeze`, wait, and let it go on with `echo 0`. When it wakes up, it believes that no time has passed. Watch in `nodes/lab/b.log` how it learns otherwise.

Ctrl-C in the first terminal stops everything. Remove the directory before you use it again: `python3 -c 'import sys; sys.path.insert(0, "lab"); from pathlib import Path; from cluster import remove; remove(Path("nodes/lab"))'`. A plain `rm -r` fails on it, because overlayfs leaves directories that not even their owner may open.

### Step 7: Measure it

<!-- file: lab/faults.py -->
~~~python
"""Takes parts of a cluster away and times the repair: lab/scope.sh python3 lab/faults.py"""

import tempfile
import time
from pathlib import Path

from cluster import Cluster, remove, wait

root = Path(tempfile.mkdtemp(prefix="faults-")) / "lab"
lab = Cluster(root)
try:
    lab.apply("v1", 4)
    before = {r["id"] for r in lab.ready(4)}
    lab.kill("orchd")
    time.sleep(3)
    lab.start("orchd")
    time.sleep(1.5)
    same = before & {r["id"] for r in lab.ready(4)}
    print(f"orchd was away for 3 s, and {len(same)} of 4 replicas are still the same")
    for node in lab.nodes:
        count = sum(r["node"] == node for r in lab.ready(4))
        start = time.monotonic()
        lab.kill(node)
        wait("new places", lambda: all(r["node"] != node for r in lab.ready(4)))
        took = time.monotonic() - start
        print(f"node {node} died with {count} of them, and 4 were ready elsewhere after {took:.1f} s")
        lab.start(node)
        time.sleep(1)
finally:
    lab.stop()
remove(root.parent)
~~~

~~~bash
lab/scope.sh python3 lab/faults.py
~~~

<!-- run: lab/scope.sh python3 -B lab/faults.py -->

~~~text
orchd was away for 3 s, and 4 of 4 replicas are still the same
node a died with 2 of them, and 4 were ready elsewhere after 2.3 s
node b died with 2 of them, and 4 were ready elsewhere after 2.3 s
node c died with 2 of them, and 4 were ready elsewhere after 2.3 s
~~~

Two seconds are the lease. The rest is noticing, placing and starting. A shorter lease would find dead nodes sooner, and would write off more nodes that were only slow. Every orchestrator makes this trade, and Kubernetes makes it far more carefully: by default, it takes minutes.

And `orchd` itself can be away without anything moving.

## Break it

Take away the patience after its own start. In `Open`, replace `start: now()` by `start: time.Time{}`, as if we'd been listening forever. The test notices:

~~~text
--- FAIL: TestOurOwnRestartIsNoReasonToMoveAnything
    cluster_test.go:180: a restart moved everything: [web-d2ohaw web-hh2yt7 web-jrgunp] became [web-3mzuqm web-l74cb4 web-ybxjoc]
~~~

Rebuild with `lab/build.sh` and run `lab/faults.py` again:

~~~text
orchd was away for 3 s, and 0 of 4 replicas are still the same
node a died with 2 of them, and 4 were ready elsewhere after 2.3 s
node b died with 2 of them, and 4 were ready elsewhere after 2.3 s
node c died with 2 of them, and 4 were ready elsewhere after 2.3 s
~~~

`orchd` restarts, sees that it hasn't heard from any node in ages, and writes all of them off. Every replica in the cluster gets replaced, at the same moment, because a program that serves no requests was restarted. **The healthiest cluster is destroyed by its own repair.** It's the most expensive kind of mistake a control plane can make, and it always looks like this: a conclusion drawn from missing information.

Put `now()` back, and rebuild.

## Check it

- `go -C control test -race ./...` passes.
- `lab/faults.py` says that 4 of 4 replicas are still the same, and that each dead node was replaced in under three seconds.
- `curl $ORCH_URL/status` without the token gives `wrong token`.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `FAILED: waited 20 s for: all nodes` | An agent couldn't start. Its reason is in `a.log` in the lab's directory |
| `the image has to be NAME@sha256:DIGEST` | You sent the file with `curl`. `orchctl apply` looks up the digest for you |
| `orchctl: couldn't pull …` | The registry isn't running, or `lab/build.sh` hasn't made the image yet |
| A replica is `sent` and stays that way | Its node is frozen or gone, and the lease hasn't run out yet |
| `no room` | Add up what you asked for. A node offers 1000 of cpu and 448 MB |
| `File exists: 'nodes/lab'` | The lab wants an empty directory. Remove the old one as shown in step 6 |

Next: [Put a door in front](04-put-a-door-in-front.md).
