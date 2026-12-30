# 04 Put a door in front

> Container orchestrator capstone · Week 2 · Time: ~5 h · Builds on: 03, [Cloud 02](../../02-rust-edge-proxy/README.md)

## The problem

Your replicas move. A minute ago the service was at 127.0.1.1:20000 and three other places, and now it's somewhere else. No client can keep up with that.

So clients get one address that never changes, and behind it a proxy that knows where the replicas are *now*. "Now" is the difficulty. Its list is always a little old: up to 100 ms on a good day, and any age at all while the control plane is down.

## The mental model

~~~text
                      POST web.localhost:8000/order
  client ────────────────────────────▶ door
                                        │  web → [k3f9ab ×2, p8d2mm ×0, w7c1xe ×1]
                                        │                    ▲ fewest requests: this one
                                        ▼
                                  127.0.1.2:20001
~~~

The door makes two decisions for each request. **Which replica?** The one with the fewest requests in progress. A slow replica collects requests, so it gets fewer new ones, and nobody has to tell the door that it's slow.

**And if that fails, may I ask another one?** You know the answer from Cloud 02: it depends on what the first replica may already have done.

| What happened | Has it seen the request? | Ask another one? |
|---|---|---|
| Nobody took the connection | No, never | Yes, any request |
| It took the request, and then nothing came | Perhaps, and perhaps it acted on it | Only if it's a question: `GET` or `HEAD` |

## The pattern

**An old answer is better than no answer.** The door keeps its last list for as long as it can't get a new one. If a replica from the list is gone, the first rule in the table takes care of it. So the *control plane* can fail without the *service* failing. People say: the data plane doesn't depend on the control plane.

## Build it

### Step 1: The list

`orchd` has to hand out the list. Add this to `cluster.go`:

<!-- edit: control/cluster/cluster.go -->
~~~go

func byID(a, b Replica) int { return cmp.Compare(a.ID, b.ID) }
~~~

Replace it with:

~~~go

// Endpoint is a replica that can take requests.
type Endpoint struct {
	ID      string `json:"id"`
	Service string `json:"service"`
	Address string `json:"address"`
}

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
			list = append(list, Endpoint{r.ID, r.Service, report.Address})
		}
	}
	return list, nil
}

func byID(a, b Replica) int { return cmp.Compare(a.ID, b.ID) }
~~~

Look at the error in the middle, because it's lesson 03's pattern again. Just after its start, `orchd` doesn't know which replicas are ready. It could send the few that it has heard of. The door would believe it, and send everything to one replica. So it says "I don't know yet", and the door goes on with the list that it has.

<!-- edit: control/cluster/cluster_test.go -->
~~~go

func TestRoomIsTakenUntilTheContainerIsGone(t *testing.T) {
~~~

Replace it with:

~~~go

func TestTheDoorGetsAWholeListOrNone(t *testing.T) {
	w := newWorld(t, "a", "b", "c")
	w.apply(web)
	w.ticks(5)
	if list, err := w.Endpoints(); err != nil || len(list) != 3 || !strings.Contains(list[0].Address, "/web-") {
		t.Fatalf("%v, %v", list, err)
	}
	w.restart()
	w.Sync("a", place.Size{CPU: 1000, Memory: 1000}, nil) // the others will say something soon
	if list, err := w.Endpoints(); err == nil {
		t.Fatalf("two nodes haven't said anything yet, and the door gets %v", list)
	}
	delete(w.nodes, "b")
	delete(w.nodes, "c")
	w.ticks(25) // or never. Then we go on without them
	if list, err := w.Endpoints(); err != nil || len(list) != 3 {
		t.Fatalf("%v, %v", list, err)
	}
}

func TestRoomIsTakenUntilTheContainerIsGone(t *testing.T) {
~~~

<!-- edit: control/api/api.go -->
~~~go
		}
	})
~~~

Replace it with:

~~~go
		}
	})
	mux.HandleFunc("POST /doors/{name}/sync", func(w http.ResponseWriter, r *http.Request) {
		list, err := c.Endpoints()
		if err != nil {
			http.Error(w, err.Error(), http.StatusServiceUnavailable)
			return
		}
		write(w, list)
	})
~~~

### Step 2: The door

<!-- file: control/door/door.go -->
~~~go
// Package door passes requests on to the replicas of a service.
package door

import (
	"context"
	"errors"
	"io"
	"log"
	"maps"
	"math/rand/v2"
	"net"
	"net/http"
	"net/http/httputil"
	"slices"
	"strings"
	"sync"
	"time"

	"switchyard/control/cluster"
)

const (
	// answerLimit is how long a replica may take until it begins to answer.
	answerLimit = 3 * time.Second
	// tries is how many replicas we ask before we give up.
	tries = 3
	// sulk is how long we avoid a replica that let us down, if there's another one.
	sulk = time.Second
)

var errNobody = errors.New("no replica is ready")

// Door is an http.Handler. The first part of the host name says which service it's for.
type Door struct {
	mu       sync.Mutex
	replicas map[string]*replica // by ID
	proxy    httputil.ReverseProxy
	http     http.RoundTripper
}

type replica struct {
	cluster.Endpoint
	listed bool // or it's only here because of the requests that it still has
	busy   int
	avoid  time.Time
}

func New() *Door {
	d := &Door{replicas: map[string]*replica{}}
	d.http = &http.Transport{
		DialContext:           (&net.Dialer{Timeout: 500 * time.Millisecond}).DialContext,
		ResponseHeaderTimeout: answerLimit,
		MaxIdleConnsPerHost:   64,
		IdleConnTimeout:       10 * time.Second,
	}
	d.proxy = httputil.ReverseProxy{
		Rewrite:   func(r *httputil.ProxyRequest) { r.Out.URL.Scheme = "http"; r.SetXForwarded() },
		Transport: d, // our RoundTrip chooses the replica
		ErrorHandler: func(w http.ResponseWriter, r *http.Request, err error) {
			status := http.StatusBadGateway
			if errors.Is(err, errNobody) {
				status = http.StatusServiceUnavailable
			}
			if !errors.Is(err, context.Canceled) {
				log.Printf("%s %s%s: %v", r.Method, r.Host, r.URL.Path, err)
			}
			http.Error(w, err.Error(), status)
		},
	}
	return d
}

func (d *Door) ServeHTTP(w http.ResponseWriter, r *http.Request) { d.proxy.ServeHTTP(w, r) }

// Update sets the replicas that get new requests. Those that aren't on the list any more finish
// what they have.
func (d *Door) Update(list []cluster.Endpoint) {
	d.mu.Lock()
	defer d.mu.Unlock()
	for _, r := range d.replicas {
		r.listed = false
	}
	for _, e := range list {
		r := d.replicas[e.ID]
		if r == nil {
			r = &replica{}
			d.replicas[e.ID] = r
		}
		r.Endpoint, r.listed = e, true // a new start may have changed the address
	}
	maps.DeleteFunc(d.replicas, func(_ string, r *replica) bool { return !r.listed && r.busy == 0 })
}

// Using returns the replicas that may still have requests from us, or get one.
func (d *Door) Using() []string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return slices.Sorted(maps.Keys(d.replicas))
}

// take chooses the replica with the fewest requests, and counts one more.
func (d *Door) take(service string, tried []*replica) *replica {
	d.mu.Lock()
	defer d.mu.Unlock()
	var best *replica
	ties, now := 0, time.Now()
	for _, r := range d.replicas {
		if !r.listed || r.Service != service || slices.Contains(tried, r) {
			continue
		}
		switch {
		case best == nil || r.avoid.After(now) != best.avoid.After(now) && best.avoid.After(now):
			best, ties = r, 1
		case r.avoid.After(now) != best.avoid.After(now) || r.busy > best.busy:
		case r.busy < best.busy:
			best, ties = r, 1
		default: // the same: each of them has an equal chance
			if ties++; rand.IntN(ties) == 0 {
				best = r
			}
		}
	}
	if best != nil {
		best.busy++
	}
	return best
}

func (d *Door) release(r *replica) {
	d.mu.Lock()
	defer d.mu.Unlock()
	if r.busy--; r.busy == 0 && !r.listed {
		delete(d.replicas, r.ID)
	}
}

// RoundTrip sends the request to a replica, and to another one if that can't do any harm.
func (d *Door) RoundTrip(request *http.Request) (*http.Response, error) {
	service, _, _ := strings.Cut(request.Host, ".")
	var tried []*replica
	why := errNobody
	for range tries {
		r := d.take(service, tried)
		if r == nil {
			break
		}
		tried = append(tried, r)
		out := request.Clone(request.Context())
		out.URL.Host = r.Address
		if request.Body != nil {
			out.Body = io.NopCloser(request.Body) // the transport closes it even if it sent nothing
		}
		response, err := d.http.RoundTrip(out)
		if err == nil {
			response.Body = &body{response.Body, sync.OnceFunc(func() { d.release(r) })}
			return response, nil
		}
		d.release(r)
		why = err
		if request.Context().Err() != nil {
			break // the client has gone, and that says nothing about the replica
		}
		d.mu.Lock()
		r.avoid = time.Now().Add(sulk)
		d.mu.Unlock()
		var dial *net.OpError
		if errors.As(err, &dial) && dial.Op == "dial" {
			continue // it has never seen the request
		}
		// It may have done what we asked, and then died. Asking again is only right for a question.
		if request.Body != nil || request.Method != http.MethodGet && request.Method != http.MethodHead {
			break
		}
	}
	return nil, why
}

// body tells us when the answer has been passed on completely.
type body struct {
	io.ReadCloser
	done func()
}

func (b *body) Close() error {
	defer b.done()
	return b.ReadCloser.Close()
}
~~~

`httputil.ReverseProxy` does the tedious part: headers, streaming, clients that hang up. We give it a `Transport` that isn't a connection, but a choice.

- **Equals are chosen at random.** Always taking the first of several idle replicas would send it nearly everything on a quiet day.
- **`avoid`** is a small breaker. For one second, a replica that let us down is only used if there's no other. The control plane needs two seconds to give up on a node, and this bridges the gap.
- **`body`** counts a request until its answer has been passed on *completely*. A download can take a minute after the header.
- **`Using`** tells the control plane which replicas may still have requests from us. Nobody reads it yet. In the next lesson, everything depends on it.

<!-- file: control/door/door_test.go -->
~~~go
package door

import (
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"switchyard/control/cluster"
)

func ask(d *Door, method string, body io.Reader) *httptest.ResponseRecorder {
	r := httptest.NewRequest(method, "http://web.localhost/", body)
	w := httptest.NewRecorder()
	d.ServeHTTP(w, r)
	return w
}

func endpoint(id string, s *httptest.Server) cluster.Endpoint {
	return cluster.Endpoint{ID: id, Service: "web", Address: s.Listener.Addr().String()}
}

func server(t *testing.T, f http.HandlerFunc) *httptest.Server {
	s := httptest.NewServer(f)
	t.Cleanup(s.Close)
	return s
}

func says(t *testing.T, what string) *httptest.Server {
	return server(t, func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, what) })
}

func TestEachServiceHasItsOwnReplicas(t *testing.T) {
	d := New()
	shop := endpoint("s", says(t, "shop"))
	shop.Service = "shop"
	d.Update([]cluster.Endpoint{shop})
	if w := ask(d, "GET", nil); w.Code != 503 {
		t.Fatalf("nobody runs web, and the answer was %d %s", w.Code, w.Body)
	}
	d.Update([]cluster.Endpoint{shop, endpoint("w", says(t, "web"))})
	if w := ask(d, "GET", nil); w.Body.String() != "web" {
		t.Fatalf("got %q", w.Body)
	}
}

func TestADeadReplicaCostsNobodyARequest(t *testing.T) {
	d := New()
	dead := says(t, "")
	list := []cluster.Endpoint{endpoint("dead", dead), endpoint("good", says(t, "good"))}
	dead.Close()
	d.Update(list)
	for range 50 {
		w := ask(d, "POST", strings.NewReader("a body that must arrive"))
		if w.Code != 200 {
			t.Fatalf("%d %s", w.Code, w.Body)
		}
	}
}

// broken takes the request, and hangs up without an answer.
func broken(t *testing.T, seen *atomic.Int32) *httptest.Server {
	return server(t, func(w http.ResponseWriter, r *http.Request) {
		seen.Add(1)
		panic(http.ErrAbortHandler)
	})
}

func TestOnlyAQuestionIsAskedTwice(t *testing.T) {
	d := New()
	var seen atomic.Int32
	d.Update([]cluster.Endpoint{endpoint("a", broken(t, &seen)), endpoint("b", broken(t, &seen))})
	if ask(d, "POST", nil); seen.Load() != 1 {
		t.Fatalf("a POST was sent %d times: perhaps it was done %[1]d times", seen.Load())
	}
	seen.Store(0)
	if ask(d, "GET", nil); seen.Load() != 2 {
		t.Fatalf("a GET was sent %d times, want once to each", seen.Load())
	}
}

func TestTheLeastBusyGetsTheNextOne(t *testing.T) {
	d := New()
	var slow, quick atomic.Int32
	wait := make(chan struct{})
	d.Update([]cluster.Endpoint{
		endpoint("slow", server(t, func(w http.ResponseWriter, r *http.Request) { slow.Add(1); <-wait })),
		endpoint("quick", server(t, func(w http.ResponseWriter, r *http.Request) { quick.Add(1) })),
	})
	var all sync.WaitGroup
	for range 100 {
		all.Go(func() { ask(d, "GET", nil) })
		time.Sleep(time.Millisecond)
	}
	if slow.Load() > 10 {
		t.Errorf("a replica that doesn't answer got %d of 100 requests", slow.Load())
	}
	close(wait)
	all.Wait()
}

func TestItIsInUseUntilTheLastAnswerIsOut(t *testing.T) {
	d := New()
	started, finish := make(chan struct{}), make(chan struct{})
	old := server(t, func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "half ")
		w.(http.Flusher).Flush()
		close(started)
		<-finish
		fmt.Fprint(w, "and half")
	})
	d.Update([]cluster.Endpoint{endpoint("old", old)})
	answer := make(chan string)
	go func() { answer <- ask(d, "GET", nil).Body.String() }()
	<-started
	d.Update([]cluster.Endpoint{endpoint("new", says(t, "new"))})
	if using := fmt.Sprint(d.Using()); using != "[new old]" {
		t.Fatalf("old is in the middle of an answer, and we use %s", using)
	}
	if w := ask(d, "GET", nil); w.Body.String() != "new" {
		t.Fatalf("a new request went to %q", w.Body)
	}
	close(finish)
	if got := <-answer; got != "half and half" {
		t.Fatalf("got %q", got)
	}
	if using := fmt.Sprint(d.Using()); using != "[new]" {
		t.Fatalf("old has nothing to do any more, and we use %s", using)
	}
}
~~~

<!-- file: control/cmd/doord/main.go -->
~~~go
// doord is the front door: clients talk to it, and it finds a replica that's ready.
package main

import (
	"flag"
	"log"
	"net/http"
	"time"

	"switchyard/control/api"
	"switchyard/control/cluster"
	"switchyard/control/door"
)

func main() {
	listen := flag.String("listen", "127.0.0.1:8000", "where clients reach us")
	control := flag.String("control", "http://127.0.0.1:7000", "where orchd is")
	token := flag.String("token", "token", "the file with the token")
	name := flag.String("name", "door", "if there's more than one")
	flag.Parse()
	orchd, err := api.NewClient(*control, *token)
	if err != nil {
		log.Fatal(err)
	}
	d := door.New()
	go func() {
		alone := false
		for range time.Tick(100 * time.Millisecond) {
			var list []cluster.Endpoint
			err := orchd.Call("POST", "/doors/"+*name+"/sync", d.Using(), &list)
			if err == nil {
				d.Update(list)
			} else if !alone {
				log.Printf("the last list has to do for now: %v", err)
			}
			alone = err != nil
		}
	}()
	log.Printf("listening on %s", *listen)
	server := &http.Server{Addr: *listen, Handler: d, ReadHeaderTimeout: 5 * time.Second}
	log.Fatal(server.ListenAndServe())
}
~~~

~~~bash
go -C control vet ./... && go -C control test -race ./...
~~~

<!-- run: test -z "$(gofmt -l control)" && go -C control vet ./... && go -C control test -race ./... -->

### Step 3: Clients who count

To see what clients notice, you need some. This one sends at a steady rate, whether or not the last answers have arrived. You know why from [Core 02](../../../../2-core/02-python-runtime-and-honest-measurement/README.md): a client that waits for each answer sends less just when things get slow, and so hides the problem.

<!-- file: control/cmd/load/main.go -->
~~~go
// load sends requests at a steady rate, whether or not the last ones have been answered, and
// counts what came back.
//
//	load [-rate 200] [-for 5s] [-method POST] URL
package main

import (
	"cmp"
	"context"
	"flag"
	"fmt"
	"io"
	"maps"
	"net"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"time"
)

func main() {
	rate := flag.Int("rate", 200, "requests per second")
	length := flag.Duration("for", 5*time.Second, "how long")
	method := flag.String("method", "POST", "a POST is never sent twice by the door, so nothing is hidden")
	flag.Parse()
	client := http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{
		MaxIdleConnsPerHost: 1000,
		// Names that end in .localhost are this machine. curl and browsers know that, Go doesn't.
		DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
			host, port, _ := net.SplitHostPort(address)
			if strings.HasSuffix(host, ".localhost") {
				address = "127.0.0.1:" + port
			}
			return (&net.Dialer{}).DialContext(ctx, network, address)
		},
	}}
	var (
		mu    sync.Mutex
		all   sync.WaitGroup
		took  []time.Duration
		count = map[string]int{}
	)
	one := func(due time.Time) {
		answer := send(&client, *method, flag.Arg(0))
		mu.Lock()
		defer mu.Unlock()
		count[answer]++
		took = append(took, time.Since(due)) // from when it was due, so that a delay of ours counts
	}
	start := time.Now()
	n := int(float64(*rate) * length.Seconds())
	for i := range n {
		due := start.Add(time.Duration(i) * time.Second / time.Duration(*rate))
		time.Sleep(time.Until(due))
		all.Go(func() { one(due) })
	}
	all.Wait()
	slices.Sort(took)
	at := func(p float64) float64 { return float64(took[int(p*float64(n-1))].Microseconds()) / 1000 }
	fmt.Printf("%d requests: p50 %.1f ms, p99 %.1f ms, slowest %.1f ms\n", n, at(0.5), at(0.99), at(1))
	failed := 0
	for _, answer := range slices.SortedFunc(maps.Keys(count), func(a, b string) int { return cmp.Compare(count[b], count[a]) }) {
		fmt.Printf("%7d  %s\n", count[answer], answer)
		if strings.HasPrefix(answer, "FAILED") {
			failed += count[answer]
		}
	}
	if failed > 0 {
		os.Exit(1)
	}
}

// send returns the version that answered, or what went wrong.
func send(client *http.Client, method, url string) string {
	request, err := http.NewRequest(method, url, nil)
	if err != nil {
		return "FAILED: " + err.Error()
	}
	response, err := client.Do(request)
	if err != nil {
		return "FAILED: " + err.Error()
	}
	defer response.Body.Close()
	body, err := io.ReadAll(response.Body)
	if err != nil {
		return "FAILED: " + err.Error()
	}
	version, _, _ := strings.Cut(string(body), " ")
	if response.StatusCode != http.StatusOK {
		return "FAILED: " + response.Status
	}
	return version
}
~~~

It sends `POST` unless you say otherwise. The door never sends those twice, so whatever goes wrong behind it becomes visible.

### Step 4: Take things away

The lab learns to start a door, and to send load through it:

<!-- edit: lab/cluster.py -->
~~~python
        self.groups = Path(os.environ["RB_CGROUP"])  # from lab/scope.sh
        self.control, self.registry = ports or (free_port(), free_port())
        self.nodes = [chr(ord("a") + i) for i in range(nodes)]
~~~

Replace it with:

~~~python
        self.groups = Path(os.environ["RB_CGROUP"])  # from lab/scope.sh
        self.control, self.registry, self.door = ports or [free_port() for _ in range(3)]
        self.nodes = [chr(ord("a") + i) for i in range(nodes)]
~~~

<!-- edit: lab/cluster.py -->
~~~python
            "REGISTRY": f"127.0.0.1:{self.registry}",
        }
~~~

Replace it with:

~~~python
            "REGISTRY": f"127.0.0.1:{self.registry}",
            "WEB": f"http://web.localhost:{self.door}",
        }
~~~

<!-- edit: lab/cluster.py -->
~~~python
        self.start("orchd")
        for port in (self.registry, self.control):
            wait(f"port {port}", lambda port=port: _listens(port))
~~~

Replace it with:

~~~python
        self.start("orchd")
        self.start("door")
        for port in (self.registry, self.control, self.door):
            wait(f"port {port}", lambda port=port: _listens(port))
~~~

<!-- edit: lab/cluster.py -->
~~~python
                return [BIN / "orchd", "-listen", listen, "-state", self.root / "state.json", *token]
        # A node of one processor has to sit on one. A quota on all of them isn't the same.
~~~

Replace it with:

~~~python
                return [BIN / "orchd", "-listen", listen, "-state", self.root / "state.json", *token]
            case "door":
                listen = f"127.0.0.1:{self.door}"
                return [BIN / "doord", "-listen", listen, "-control", self.env["ORCH_URL"], *token]
        # A node of one processor has to sit on one. A quota on all of them isn't the same.
~~~

<!-- edit: lab/cluster.py -->
~~~python
        return done.stdout
~~~

Replace it with:

~~~python
        return done.stdout

    def answers(self, service: str = "web") -> bool:
        """Whether a request to the service gets through the door."""
        url = f"http://127.0.0.1:{self.door}/"
        request = urllib.request.Request(url, headers={"Host": f"{service}.localhost"})
        try:
            with urllib.request.urlopen(request, timeout=5) as answer:
                return answer.status == 200
        except OSError:
            return False

    def load(
        self, path: str = "/", rate: int = 200, seconds: float = 5,
        method: str = "POST", service: str = "web", url: str | None = None,
    ) -> subprocess.Popen:
        """Requests at a steady rate, in the background: through the door, or to one URL."""
        wait("an answer through the door", lambda: self.answers(service))  # its list may be old
        url = url or f"http://{service}.localhost:{self.door}"
        command = [BIN / "load", "-rate", rate, "-for", f"{seconds}s", "-method", method, url + path]
        return subprocess.Popen([str(a) for a in command], stdout=subprocess.PIPE, text=True)
~~~

<!-- edit: lab/cluster.py -->
~~~python
        sys.exit(__doc__)
    lab = Cluster(Path(sys.argv[1]), int((sys.argv + ["3"])[2]), ports=(7000, 5001))
    print(f"ready. In another terminal: . {sys.argv[1]}/env")
~~~

Replace it with:

~~~python
        sys.exit(__doc__)
    lab = Cluster(Path(sys.argv[1]), int((sys.argv + ["3"])[2]), ports=(7000, 5001, 8000))
    print(f"ready. In another terminal: . {sys.argv[1]}/env")
~~~

<!-- file: lab/traffic.py -->
~~~python
"""Takes things away under load, and counts what the clients notice.

    lab/scope.sh python3 lab/traffic.py
"""

import tempfile
import time
from collections.abc import Callable
from pathlib import Path

from cluster import Cluster, remove

root = Path(tempfile.mkdtemp(prefix="traffic-")) / "lab"
lab = Cluster(root)


def during(what: str, act: Callable[[], None], seconds: float = 5, **load: object) -> None:
    """Sends requests, and does something to the cluster after the first second."""
    requests = lab.load(seconds=seconds, **load)
    time.sleep(1)
    act()
    print(f"-- {what}\n{requests.communicate()[0]}", end="", flush=True)


def busy_node() -> str:
    return lab.ready(4)[0]["node"]


try:
    lab.apply("v1", 4)
    lab.ready(4)
    during("nothing happens", lambda: None)
    during("orchd dies", lambda: lab.kill("orchd"))
    lab.start("orchd")
    time.sleep(1)
    node = busy_node()
    during(f"node {node} dies", lambda: lab.kill(node))
    lab.start(node)
    for method in "POST", "GET":
        time.sleep(3)
        node = busy_node()
        during(f"node {node} freezes, {method}", lambda: lab.freeze(node), method=method)
        lab.freeze(node, False)
finally:
    lab.stop()
remove(root.parent)
~~~

~~~bash
lab/build.sh && lab/scope.sh python3 lab/traffic.py
~~~

<!-- run: lab/build.sh && lab/scope.sh python3 -B lab/traffic.py -->

~~~text
-- nothing happens
1000 requests: p50 1.6 ms, p99 2.2 ms, slowest 2.4 ms
   1000  v1
-- orchd dies
1000 requests: p50 1.6 ms, p99 2.2 ms, slowest 2.4 ms
   1000  v1
-- node a dies
1000 requests: p50 1.5 ms, p99 2.2 ms, slowest 5.2 ms
   1000  v1
-- node b freezes, POST
1000 requests: p50 1.6 ms, p99 2.3 ms, slowest 3001.5 ms
    998  v1
      2  FAILED: 502 Bad Gateway
-- node a freezes, GET
1000 requests: p50 1.6 ms, p99 2.2 ms, slowest 3002.1 ms
   1000  v1
~~~

- **Without `orchd`, nobody notices anything.** It was dead for four of the five seconds.
- **A dead node costs nothing either.** For up to two seconds, the door had dead replicas on its list. They refused the connection, and that's the harmless kind of failure.
- **A frozen node is worse than a dead one.** The kernel still accepts connections for the frozen program. So the door sends its request, and waits. After three seconds it gives up, and for a `POST` it can't do anything but say so. The `GET`s got their answer from another replica, but 3 seconds late.

How many requests hit the frozen node depends on luck: once one of its replicas has a request that doesn't end, the door prefers the others.

Could the door do better? It could wait for less than three seconds, and then it would give up on requests that really take that long. The honest answer to the client is `502`: we don't know whether it was done. What makes that bearable is a client that can safely ask again, with an idempotency key, as in [Core 01](../../../../2-core/01-go-runtime-and-reliable-services/README.md).

Start the lab as in lesson 03, and use the door yourself:

~~~bash
. nodes/lab/env; orchctl apply web.json; sleep 1
curl $WEB; curl $WEB; curl -d x $WEB
~~~

Names that end in `.localhost` always mean this machine, so you need no DNS.

## Break it

Let the door ask twice whatever the method is. In `RoundTrip`, take out the `if` that ends with `break` after "It may have done what we asked". The test:

~~~text
--- FAIL: TestOnlyAQuestionIsAskedTwice
    door_test.go:79: a POST was sent 2 times: perhaps it was done 2 times
~~~

Notice that `lab/traffic.py` would look *better* now: the `POST`s to the frozen node get an answer from somebody else. That's the trap. The graph gets greener, and somewhere a customer is charged twice, once by the replica that woke up again.

Put it back.

## Check it

- `go -C control test -race ./...` passes.
- In `lab/traffic.py`, no request fails while `orchd` or a node is dead. Only `POST`s to a frozen node may.
- `curl $WEB` answers while `orchd` isn't running.

## If it goes wrong

| Symptom | Likely cause |
|---|---|
| `503 … no replica is ready` | Is the first part of the host name the service's name? `web.localhost` asks for `web` |
| `lookup web.localhost: no such host` | The program doesn't know about `.localhost`. Use `curl -H 'Host: web.localhost' 127.0.0.1:8000` |
| `the last list has to do for now` in `door.log` | `orchd` is away. That's allowed |
| Requests fail when a node dies | Is it really refused connections? Look at the error in `door.log`. `EOF` means that the replica had already taken the request |

Next: [Replace it while it's running](05-replace-it-while-its-running.md).
