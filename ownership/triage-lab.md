# Triage lab: inherit a degraded Switchyard

> Practice: Production ownership · Time: ~4 h · Builds on: all of [Core 08](../2-core/08-shipping-safely/README.md), and [Core 07 lesson 02](../2-core/07-distributed-systems-fundamentals/lessons/02-elect-a-leader-with-a-quorum.md) on elections · **Optional:** Core 08 is done without it

<!-- continue: ../2-core/08-shipping-safely -->

## The situation

You've been away for two weeks. While you were gone, your team shipped four changes to Switchyard, and today you take over as its owner. The handoff note from the last person on call reads:

> The probe alert fired twice overnight. Both times it cleared after we restarted the gateway. Writers say writes are slow at night, when the importer runs. The gateway log is full of TLS handshake errors, which might be related. We never got latency numbers: the gateway only logs status codes.

None of the four changes is wrong on its face. Each passed review, its tests and the Core 08 gate. Together they leave the system with several problems at once, and the handoff note mixes real problems with noise. That's what inheriting a system is usually like.

Your job is to own it. That means deciding what to fix first, what to leave alone on purpose, and why, and then fixing what you decided to fix. Fixing everything isn't the goal. A good owner spends the first hour on the problem that takes everyone down, and writes down what can wait.

You'll work in this order, and the order matters:

1. Apply the inherited changes to your Core 08 code and check that their tests pass.
2. Start the system as production runs it, and learn where its signals are.
3. **Triage it.** Gather evidence, decide the order, and write `TRIAGE.md` before you change any code.
4. Run the lab's gate on the inherited code. It triggers each problem the lab expects you to fix.
5. Fix what your triage says to fix, until the gate passes.
6. Compare your triage with a worked one.

**Don't read the lab's gate, its code or [its page](gate/triage-lab.md) before you've written your triage.** Each check is named after the problem it triggers, so reading them first gives the answers away.

### Timed mode (optional)

Real incidents don't wait for a careful read. If you want that pressure, give yourself 30 minutes from the moment `ops/triage/up.sh` prints `Switchyard is up` to a written root cause: one paragraph that names the problem taking clients down, the evidence for it, and what makes it worse. Use only what the running system gives you: the probe and importer output, the logs, metad's status endpoint, the process tables in `/proc`, and `ship-load`. There are no traces, because the core doesn't teach distributed tracing.

Then carry on with step 3 at your own pace. The gate doesn't check the time. Note how long you took, and what you'd look at first next time.

## The inherited changes

> **Follow the leader, add the nightly importer, fail over faster**
>
> - **The gateway follows the leader.** `-upstream` now takes all three peers' sockets. Only the leader accepts commands, and the others answer `409`, so the gateway tries the peers in turn, starting with the one that answered last time. Each try gets its own 750 ms to answer, so a slow follower doesn't use up the leader's time.
> - **The nightly importer.** A new client identity, `urn:switchyard:importer`, may only `put`. `cmd/ship-load` sends commands from many connections at once and prints one summary line a second. The importer runs it with 48 commands in flight. It also works as a measuring tool with any other certificate.
> - **Faster failover.** `metad` takes `-election-ticks`. Production sets it to 2 (50 ms) in `ops/triage/switchyard.env`, down from the 12 that was compiled in, so a dead leader is replaced sooner.
> - **Failed handshakes are logged.** The gateway's HTTP server logs to standard error instead of discarding, because failed handshakes are how certificate problems surface.
>
> `ops/triage/up.sh` runs production on one machine: three peers, the gateway with an open-file limit of 4,096 (like systemd's `LimitNOFILE`), the probe, the importer, and the load balancer's TCP health check. `ops/triage/down.sh` stops it.
>
> **Testing:** `TestGatewayFollowsLeader` checks that a follower's `409` moves a command on to the leader. All tests and the Core 08 gate pass.

The diff, against the code Core 08's lessons leave you with:

<!-- file: inherited.patch -->
~~~diff
diff --git a/.gitignore b/.gitignore
index 021cdc3..fede5b2 100644
--- a/.gitignore
+++ b/.gitignore
@@ -2,3 +2,4 @@
 /klog/target/
 *.klog
 *.sock
+/run/
diff --git a/cmd/metad/main.go b/cmd/metad/main.go
index 2e1d227..a2bcfdc 100644
--- a/cmd/metad/main.go
+++ b/cmd/metad/main.go
@@ -25,11 +25,12 @@ func run() error {
 	routes := flag.String("peers", "", "comma-separated Unix socket paths in ID order")
 	path := flag.String("wal", "", "path to this peer's klog")
 	writer := flag.String("writer", "", "path to the metad-wal executable")
+	election := flag.Int("election-ticks", 12, "25 ms ticks a follower waits for the leader before it campaigns (randomized up to double)")
 	flag.Parse()
 
 	peers := strings.Split(*routes, ",")
 	if len(peers) != 3 || slices.Contains(peers, "") || *id < 1 || *id > len(peers) ||
-		*listen == "" || *path == "" || *writer == "" {
+		*listen == "" || *path == "" || *writer == "" || *election < 1 {
 		return errors.New("supply -id, -listen, -peers (three paths), -wal, and -writer")
 	}
 	if peers[0] == peers[1] || peers[0] == peers[2] || peers[1] == peers[2] {
@@ -50,6 +51,7 @@ func run() error {
 	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
 	defer stop()
 	node := metad.New(*id, len(peers), time.Now().UnixNano(), stable, disk)
+	node.SetElectionTicks(*election)
 	server := &http.Server{
 		Handler: node.Handler(), ReadTimeout: time.Second, WriteTimeout: 2 * time.Second,
 		IdleTimeout: 3 * time.Second,
diff --git a/cmd/ship-gateway/main.go b/cmd/ship-gateway/main.go
index e0bf6c6..f7e76f5 100644
--- a/cmd/ship-gateway/main.go
+++ b/cmd/ship-gateway/main.go
@@ -5,12 +5,12 @@ import (
 	"crypto/tls"
 	"errors"
 	"flag"
-	"io"
 	"log"
 	"net"
 	"net/http"
 	"os"
 	"os/signal"
+	"strings"
 	"syscall"
 	"time"
 
@@ -19,14 +19,17 @@ import (
 
 func run() error {
 	listen := flag.String("listen", "127.0.0.1:0", "gateway address")
-	upstream := flag.String("upstream", "", "private metad socket")
+	upstream := flag.String("upstream", "", "private metad sockets, comma-separated; the leader answers")
 	ca := flag.String("ca", "", "client trust root PEM")
 	cert := flag.String("cert", "", "gateway certificate PEM")
 	key := flag.String("key", "", "gateway private key PEM")
 	flag.Parse()
 
-	if err := edge.CheckSocketPath(*upstream); err != nil {
-		return err
+	paths := strings.Split(*upstream, ",")
+	for _, path := range paths {
+		if err := edge.CheckSocketPath(path); err != nil {
+			return err
+		}
 	}
 	cfg, err := edge.TLSConfig(*ca, *cert, *key, true)
 	if err != nil {
@@ -37,15 +40,18 @@ func run() error {
 		return err
 	}
 	defer listener.Close()
-	transport := edge.UnixTransport(*upstream)
-	defer transport.CloseIdleConnections()
-	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
-		return http.ErrUseLastResponse
-	}}
+	var peers []*http.Client
+	for _, path := range paths {
+		transport := edge.UnixTransport(path)
+		defer transport.CloseIdleConnections()
+		peers = append(peers, &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
+			return http.ErrUseLastResponse
+		}})
+	}
 	server := &http.Server{
-		Handler: edge.Gateway(client, log.Default()), ReadTimeout: time.Second,
+		Handler: edge.Gateway(peers, log.Default()), ReadTimeout: time.Second,
 		WriteTimeout: 2 * time.Second, IdleTimeout: 3 * time.Second,
-		ErrorLog: log.New(io.Discard, "", 0),
+		ErrorLog: log.Default(), // Show failed handshakes: they're how certificate problems surface.
 	}
 	log.Printf("listen=%s", listener.Addr())
 	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
diff --git a/cmd/ship-load/main.go b/cmd/ship-load/main.go
new file mode 100644
index 0000000..06df6b1
--- /dev/null
+++ b/cmd/ship-load/main.go
@@ -0,0 +1,157 @@
+// Command ship-load sends commands through the gateway from several
+// connections at once and prints one summary line a second. The nightly
+// importer runs it with the importer certificate; it also works as a
+// measuring tool with any other identity.
+package main
+
+import (
+	"bytes"
+	"context"
+	"encoding/json"
+	"errors"
+	"flag"
+	"fmt"
+	"io"
+	"log"
+	"net/http"
+	"os"
+	"os/signal"
+	"slices"
+	"strconv"
+	"sync"
+	"syscall"
+	"time"
+
+	"switchyard/metad/internal/edge"
+)
+
+type result struct {
+	status  int
+	elapsed time.Duration
+}
+
+type second struct {
+	At       string         `json:"at"`
+	Sent     int            `json:"sent"`
+	Statuses map[string]int `json:"statuses"`
+	P50ms    float64        `json:"p50_ms"`
+	P99ms    float64        `json:"p99_ms"`
+}
+
+func send(client *http.Client, url string, body []byte) result {
+	start := time.Now()
+	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
+	defer cancel()
+	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
+	if err != nil {
+		return result{0, time.Since(start)}
+	}
+	req.Header.Set("Content-Type", "application/json")
+	res, err := client.Do(req)
+	if err != nil {
+		return result{0, time.Since(start)}
+	}
+	io.Copy(io.Discard, io.LimitReader(res.Body, edge.ResponseLimit))
+	res.Body.Close()
+	elapsed := time.Since(start)
+	if res.StatusCode == http.StatusTooManyRequests {
+		// Told to slow down: wait as long as Retry-After asks, or 100 ms.
+		wait := 100 * time.Millisecond
+		if s, err := strconv.Atoi(res.Header.Get("Retry-After")); err == nil && s > 0 {
+			wait = time.Duration(s) * time.Second
+		}
+		time.Sleep(wait)
+	}
+	return result{res.StatusCode, elapsed}
+}
+
+func percentile(sorted []time.Duration, p float64) float64 {
+	if len(sorted) == 0 {
+		return 0
+	}
+	return float64(sorted[int(p*float64(len(sorted)-1))].Microseconds()) / 1000
+}
+
+func run() error {
+	url := flag.String("url", "", "HTTPS command URL")
+	op := flag.String("op", "put", "get or put")
+	prefix := flag.String("key-prefix", "import", "put writes keys PREFIX-WORKER-N; get reads the key PREFIX")
+	concurrency := flag.Int("concurrency", 8, "requests in flight at once")
+	duration := flag.Duration("duration", 0, "stop after this long; zero runs until interrupted")
+	ca := flag.String("ca", "", "server trust root PEM")
+	cert := flag.String("cert", "", "client certificate PEM")
+	key := flag.String("key", "", "client private key PEM")
+	flag.Parse()
+	if *url == "" || *concurrency < 1 || (*op != "get" && *op != "put") {
+		return errors.New("supply -url, -op get|put and a positive -concurrency")
+	}
+	cfg, err := edge.TLSConfig(*ca, *cert, *key, false)
+	if err != nil {
+		return err
+	}
+	transport := &http.Transport{TLSClientConfig: cfg, MaxIdleConnsPerHost: *concurrency}
+	defer transport.CloseIdleConnections()
+	client := &http.Client{Transport: transport}
+
+	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
+	defer stop()
+	if *duration > 0 {
+		var cancel context.CancelFunc
+		ctx, cancel = context.WithTimeout(ctx, *duration)
+		defer cancel()
+	}
+	results := make(chan result, 1024)
+	var workers sync.WaitGroup
+	for w := range *concurrency {
+		workers.Go(func() {
+			for n := 0; ctx.Err() == nil; n++ {
+				c := edge.Command{Op: "put", Key: fmt.Sprintf("%s-%d-%d", *prefix, w, n), Value: "v"}
+				if *op == "get" {
+					c = edge.Command{Op: "get", Key: *prefix} // read one existing key
+				}
+				body, _ := json.Marshal(c)
+				results <- send(client, *url, body)
+			}
+		})
+	}
+	go func() { workers.Wait(); close(results) }()
+
+	out := json.NewEncoder(os.Stdout)
+	tick := time.NewTicker(time.Second)
+	defer tick.Stop()
+	row := second{Statuses: map[string]int{}}
+	var times []time.Duration
+	flush := func() error {
+		slices.Sort(times)
+		row.At = time.Now().UTC().Format("15:04:05")
+		row.P50ms, row.P99ms = percentile(times, 0.50), percentile(times, 0.99)
+		err := out.Encode(row)
+		row, times = second{Statuses: map[string]int{}}, times[:0]
+		return err
+	}
+	for {
+		select {
+		case r, ok := <-results:
+			if !ok {
+				return flush()
+			}
+			row.Sent++
+			name := fmt.Sprint(r.status)
+			if r.status == 0 {
+				name = "error"
+			}
+			row.Statuses[name]++
+			times = append(times, r.elapsed)
+		case <-tick.C:
+			if err := flush(); err != nil {
+				return err
+			}
+		}
+	}
+}
+
+func main() {
+	if err := run(); err != nil {
+		log.Fatal(err)
+	}
+}
diff --git a/internal/edge/gateway.go b/internal/edge/gateway.go
index 781e4e4..45f1bc8 100644
--- a/internal/edge/gateway.go
+++ b/internal/edge/gateway.go
@@ -8,6 +8,7 @@ import (
 	"log"
 	"net"
 	"net/http"
+	"sync/atomic"
 	"time"
 )
 
@@ -23,10 +24,15 @@ func UnixTransport(path string) *http.Transport {
 		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
 			return (&net.Dialer{}).DialContext(ctx, "unix", path)
 		},
+		ResponseHeaderTimeout: 750 * time.Millisecond,
 	}
 }
 
-func Gateway(client *http.Client, logger *log.Logger) http.Handler {
+// Gateway forwards each permitted command to the first peer that accepts it.
+// Only the leader accepts commands; the others answer 409. It starts with the
+// peer that answered last time, so most commands take one hop.
+func Gateway(peers []*http.Client, logger *log.Logger) http.Handler {
+	var leader atomic.Int64
 	mux := http.NewServeMux()
 	mux.HandleFunc("POST /command", func(w http.ResponseWriter, r *http.Request) {
 		status := http.StatusBadRequest
@@ -43,30 +49,37 @@ func Gateway(client *http.Client, logger *log.Logger) http.Handler {
 		}
 		status = http.StatusServiceUnavailable
 		body, _ := json.Marshal(c)
-		ctx, cancel := context.WithTimeout(r.Context(), 750*time.Millisecond)
-		defer cancel()
-		req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://metad/command", bytes.NewReader(body))
-		if err != nil {
-			http.Error(w, "upstream unavailable", status)
-			return
-		}
-		req.Header.Set("Content-Type", "application/json")
-		res, err := client.Do(req)
-		if err != nil {
-			http.Error(w, "upstream unavailable", status)
-			return
-		}
-		defer res.Body.Close()
-		raw, err := io.ReadAll(io.LimitReader(res.Body, ResponseLimit+1))
-		var value *Metadata
-		if res.StatusCode != http.StatusOK || err != nil || len(raw) > ResponseLimit ||
-			json.Unmarshal(raw, &value) != nil || value == nil {
-			http.Error(w, "upstream unavailable", status)
+		first := int(leader.Load())
+		for i := range peers {
+			n := (first + i) % len(peers)
+			// Each try gets the transport's header timeout, so a slow follower
+			// doesn't use up the leader's time.
+			req, err := http.NewRequest(http.MethodPost, "http://metad/command", bytes.NewReader(body))
+			if err != nil {
+				break
+			}
+			req.Header.Set("Content-Type", "application/json")
+			res, err := peers[n].Do(req)
+			if err != nil {
+				continue
+			}
+			if res.StatusCode == http.StatusConflict {
+				continue // not the leader; try the next peer
+			}
+			leader.Store(int64(n))
+			defer res.Body.Close()
+			raw, err := io.ReadAll(io.LimitReader(res.Body, ResponseLimit+1))
+			var value *Metadata
+			if res.StatusCode != http.StatusOK || err != nil || len(raw) > ResponseLimit ||
+				json.Unmarshal(raw, &value) != nil || value == nil {
+				break
+			}
+			status = http.StatusOK
+			w.Header().Set("Content-Type", "application/json")
+			json.NewEncoder(w).Encode(value)
 			return
 		}
-		status = http.StatusOK
-		w.Header().Set("Content-Type", "application/json")
-		json.NewEncoder(w).Encode(value)
+		http.Error(w, "upstream unavailable", status)
 	})
 	return mux
 }
diff --git a/internal/edge/gateway_test.go b/internal/edge/gateway_test.go
index 66a720a..9691d3d 100644
--- a/internal/edge/gateway_test.go
+++ b/internal/edge/gateway_test.go
@@ -32,7 +32,7 @@ func TestGatewayBoundary(t *testing.T) {
 			`{"found":true,"value":"test-canary"}`,
 		))}, nil
 	})}
-	handler := Gateway(upstream, log.New(&logs, "", 0))
+	handler := Gateway([]*http.Client{upstream}, log.New(&logs, "", 0))
 	for _, x := range []struct {
 		role string
 		want int
@@ -83,3 +83,26 @@ func TestPrivatePaths(t *testing.T) {
 	}
 	t.Log("shared upstream directory and readable private key were both rejected")
 }
+
+func TestGatewayFollowsLeader(t *testing.T) {
+	peer := func(code int, calls *int) *http.Client {
+		return &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
+			*calls++
+			return &http.Response{StatusCode: code, Body: io.NopCloser(strings.NewReader(
+				`{"found":true,"value":"v"}`,
+			))}, nil
+		})}
+	}
+	var follower, leader, unused int
+	handler := Gateway([]*http.Client{peer(409, &follower), peer(200, &leader), peer(200, &unused)},
+		log.New(io.Discard, "", 0))
+	r := httptest.NewRequest("POST", "/command", strings.NewReader(`{"Op":"get","Key":"k"}`))
+	name, _ := url.Parse("urn:switchyard:reader")
+	r.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{{URIs: []*url.URL{name}}}}}
+	w := httptest.NewRecorder()
+	handler.ServeHTTP(w, r)
+	if w.Code != 200 || follower != 1 || leader != 1 || unused != 0 {
+		t.Fatalf("code=%d calls=%d,%d,%d", w.Code, follower, leader, unused)
+	}
+	t.Log("a follower's 409 moved the command on to the leader")
+}
diff --git a/internal/edge/policy.go b/internal/edge/policy.go
index 9c5f617..7b4d4cc 100644
--- a/internal/edge/policy.go
+++ b/internal/edge/policy.go
@@ -31,6 +31,8 @@ func allowed(identity, operation string) bool {
 		return operation == "get"
 	case "urn:switchyard:writer":
 		return operation == "get" || operation == "put"
+	case "urn:switchyard:importer":
+		return operation == "put"
 	default:
 		return false
 	}
diff --git a/internal/metad/runtime.go b/internal/metad/runtime.go
index 8eb38dc..d9b6cb4 100644
--- a/internal/metad/runtime.go
+++ b/internal/metad/runtime.go
@@ -53,6 +53,9 @@ func New(id, members int, seed int64, stable raft.Stable, disk interface{ Save(r
 	}
 }
 
+// SetElectionTicks sets the election timeout in 25 ms ticks. Call it before Run.
+func (r *Runtime) SetElectionTicks(ticks int) { r.node.SetElectionTicks(ticks) }
+
 func (r *Runtime) Run(ctx context.Context, routes []string) error {
 	wire := newTransport(ctx, r.id, routes)
 	defer wire.close()
diff --git a/internal/raft/node.go b/internal/raft/node.go
index 45666db..9ab7545 100644
--- a/internal/raft/node.go
+++ b/internal/raft/node.go
@@ -36,6 +36,9 @@ type Ready struct {
 	Applied  []Applied
 }
 
+// HeartbeatTicks is how often a leader sends appends, even empty ones.
+const HeartbeatTicks = 3
+
 type Node struct {
 	id       int
 	members  int // IDs are contiguous, starting at 1.
@@ -46,6 +49,7 @@ type Node struct {
 	votes    map[int]bool
 	elapsed  int
 	deadline int
+	election int // A follower campaigns after election to 2*election-1 ticks without a leader.
 	rng      *rand.Rand
 	ready    Ready
 	log      []Entry
@@ -54,7 +58,7 @@ type Node struct {
 }
 
 func New(id, members int, seed int64) *Node {
-	n := &Node{id: id, members: members, role: Follower, rng: rand.New(rand.NewSource(seed))}
+	n := &Node{id: id, members: members, role: Follower, election: 12, rng: rand.New(rand.NewSource(seed))}
 	n.log = []Entry{{}} // Index zero is the sentinel.
 	n.resetTimer()
 	return n
@@ -77,13 +81,19 @@ func (n *Node) send(to int, message Message) {
 
 func (n *Node) resetTimer() {
 	n.elapsed = 0
-	n.deadline = 12 + n.rng.Intn(12)
+	n.deadline = n.election + n.rng.Intn(n.election)
+}
+
+// SetElectionTicks changes the election timeout. Slow disks need a longer one.
+func (n *Node) SetElectionTicks(ticks int) {
+	n.election = ticks
+	n.resetTimer()
 }
 
 func (n *Node) Tick() {
 	n.elapsed++
 	if n.role == Leader {
-		if n.elapsed >= 3 {
+		if n.elapsed >= HeartbeatTicks {
 			n.elapsed = 0
 			n.broadcast()
 		}
diff --git a/ops/pki.sh b/ops/pki.sh
index c5bae04..4bdb5da 100644
--- a/ops/pki.sh
+++ b/ops/pki.sh
@@ -21,3 +21,4 @@ issue() {
 issue gateway serverAuth IP:127.0.0.1
 issue reader clientAuth URI:urn:switchyard:reader
 issue writer clientAuth URI:urn:switchyard:writer
+issue importer clientAuth URI:urn:switchyard:importer
diff --git a/ops/triage/down.sh b/ops/triage/down.sh
new file mode 100755
index 0000000..7766991
--- /dev/null
+++ b/ops/triage/down.sh
@@ -0,0 +1,14 @@
+#!/usr/bin/env bash
+# Stop everything ops/triage/up.sh started. Keeps run/ (logs, data, certificates)
+# so a restart picks up the same cluster; delete run/ for a fresh one.
+set -uo pipefail
+cd "$(dirname -- "$0")/../.."
+[[ -e run/pids ]] || { echo "nothing running"; exit 0; }
+while read -r name pid; do
+  kill "$pid" 2>/dev/null && echo "stopped $name ($pid)"
+done < run/pids
+sleep 0.5
+while read -r name pid; do
+  kill -0 "$pid" 2>/dev/null && kill -9 "$pid"
+done < run/pids
+rm -f run/pids run/*.sock
diff --git a/ops/triage/switchyard.env b/ops/triage/switchyard.env
new file mode 100644
index 0000000..cd3f536
--- /dev/null
+++ b/ops/triage/switchyard.env
@@ -0,0 +1,7 @@
+# Production settings for the lab's Switchyard. ops/triage/up.sh reads them.
+ELECTION_TICKS=2              # metad -election-ticks (25 ms each); lowered for faster failover
+GATEWAY_ADDR=127.0.0.1:9443   # where clients reach the gateway
+GATEWAY_NOFILE=4096           # the gateway's open-file limit, like systemd's LimitNOFILE
+IMPORTER_CONCURRENCY=48       # requests the nightly importer keeps in flight
+PROBE_INTERVAL=250ms          # pause between synthetic probe attempts
+HEALTHCHECK_INTERVAL=0.5      # seconds between the load balancer's TCP checks
diff --git a/ops/triage/up.sh b/ops/triage/up.sh
new file mode 100755
index 0000000..0e39515
--- /dev/null
+++ b/ops/triage/up.sh
@@ -0,0 +1,61 @@
+#!/usr/bin/env bash
+# Start the lab's Switchyard as production runs it: three metad peers, the
+# gateway, the synthetic probe, the nightly importer and the load balancer's
+# TCP health check. Everything lives in ./run; ops/triage/down.sh stops it.
+set -euo pipefail
+cd "$(dirname -- "$0")/../.."
+source ops/triage/switchyard.env
+run=$PWD/run
+if [[ -e "$run/pids" ]]; then
+  echo "already running; stop it first with ops/triage/down.sh" >&2
+  exit 1
+fi
+mkdir -p bin
+mkdir -m 700 -p "$run"
+cargo build --quiet --release --manifest-path klog/Cargo.toml --bin metad-wal
+cp klog/target/release/metad-wal bin/
+for cmd in metad ship-gateway ship-probe ship-load; do
+  go build -buildvcs=false -o "bin/$cmd" "./cmd/$cmd"
+done
+[[ -d "$run/pki" ]] || bash ops/pki.sh "$run/pki" 2>/dev/null >/dev/null
+pki=$run/pki
+socks=$run/peer-1.sock,$run/peer-2.sock,$run/peer-3.sock
+
+started() { echo "$1 $2" >> "$run/pids"; }
+for id in 1 2 3; do
+  bin/metad -id "$id" -listen "$run/peer-$id.sock" -peers "$socks" -wal "$run/peer-$id.klog" \
+    -writer bin/metad-wal -election-ticks "$ELECTION_TICKS" >> "$run/peer-$id.log" 2>&1 &
+  started "peer-$id" $!
+done
+for id in 1 2 3; do
+  until [[ -S "$run/peer-$id.sock" ]]; do sleep 0.05; done
+done
+(ulimit -n "$GATEWAY_NOFILE"; exec bin/ship-gateway -listen "$GATEWAY_ADDR" -upstream "$socks" \
+  -ca "$pki/ca.crt" -cert "$pki/gateway.crt" -key "$pki/gateway.key") >> "$run/gateway.log" 2>&1 &
+started gateway $!
+until grep -q "listen=" "$run/gateway.log"; do sleep 0.05; done
+
+url=https://$GATEWAY_ADDR/command
+client() { echo -url "$url" -ca "$pki/ca.crt" -cert "$pki/$1.crt" -key "$pki/$1.key"; }
+# The probe reads a key the writer sets once.
+printf 'switchyard-probe-ok' > "$run/expected"
+for _ in $(seq 50); do
+  curl -sf --cacert "$pki/ca.crt" --cert "$pki/writer.crt" --key "$pki/writer.key" \
+    -d '{"Op":"put","Key":"probe","Value":"switchyard-probe-ok"}' "$url" > /dev/null && break
+  sleep 0.2
+done
+bin/ship-probe $(client reader) -lookup probe -expect-file "$run/expected" \
+  -interval "$PROBE_INTERVAL" >> "$run/probe.jsonl" 2>> "$run/probe.log" &
+started probe $!
+bin/ship-load $(client importer) -op put -key-prefix import -concurrency "$IMPORTER_CONCURRENCY" \
+  >> "$run/importer.jsonl" 2>> "$run/importer.log" &
+started importer $!
+# The load balancer opens a TCP connection to see that the gateway listens, then closes it.
+(while sleep "$HEALTHCHECK_INTERVAL"; do
+  (exec 3<>"/dev/tcp/${GATEWAY_ADDR%:*}/${GATEWAY_ADDR#*:}") 2>/dev/null || true
+done) > /dev/null 2>&1 &
+started healthcheck $!
+
+echo "Switchyard is up. Processes:"
+cat "$run/pids"
+echo "Logs and observations are in run/."
~~~

## Step 1: Apply them

Make your Core 08 directory a Git repository, if it isn't one yet, and commit the finished module, so the inherited changes and your fixes each show up as their own diff. Check first that it has the `.gitignore` from [Core 07's Before you start](../2-core/07-distributed-systems-fundamentals/lessons/00-before-you-start.md), which keeps build output, logs and sockets out of the commit:

~~~bash
git init -b main && git add -A && git commit -m "Core 08 finished"
~~~

<!-- run: git init -q -b main && git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Core 08 finished" -->

Then work on a branch. Save the diff above as `inherited.patch` at the top of the directory (the code block's copy button keeps the tabs and trailing spaces a patch needs), check that it applies, and apply it:

~~~bash
git switch -c on-call
git apply --check inherited.patch && git apply inherited.patch && rm inherited.patch
git status --short
~~~

<!-- run: git switch -q -c on-call && git apply inherited.patch && rm inherited.patch -->

~~~text
Switched to a new branch 'on-call'
 M .gitignore
 M cmd/metad/main.go
 M cmd/ship-gateway/main.go
 M internal/edge/gateway.go
 M internal/edge/gateway_test.go
 M internal/edge/policy.go
 M internal/metad/runtime.go
 M internal/raft/node.go
 M ops/pki.sh
?? cmd/ship-load/
?? ops/triage/
~~~

If `git apply --check` fails, your code differs from the lessons somewhere the patch touches. Run `git apply --reject inherited.patch`, which applies every part that fits and leaves each part that doesn't in a `.rej` file next to its target. Make those few changes by hand.

Run the checks the team ran:

<!-- run: test -z "$(gofmt -l .)" && go vet ./... && go test -race -count=1 ./... -->

~~~bash
test -z "$(gofmt -l .)" && go vet ./...
go test -race -count=1 ./... 2>&1 | grep -v "no test files"
~~~

~~~text
ok  	switchyard/metad/cmd/ship-probe	1.030s
ok  	switchyard/metad/internal/cluster	1.758s
ok  	switchyard/metad/internal/edge	1.028s
ok  	switchyard/metad/internal/metad	1.109s
ok  	switchyard/metad/internal/raft	1.034s
ok  	switchyard/metad/internal/ring	1.193s
ok  	switchyard/metad/internal/simnet	1.034s
ok  	switchyard/metad/internal/sli	1.086s
ok  	switchyard/metad/internal/wal	1.103s
~~~

Green. Commit it as the team's work, so `git diff` shows your fixes separately later:

~~~bash
git add -A && git commit -m "Inherited changes"
~~~

<!-- run: git add -A && git -c user.name=Learner -c user.email=learner@example.com commit -qm "Inherited changes" -->

## Step 2: Start production, and find its signals

Start it. The script builds the Rust writer and the four Go commands into `bin/`, issues certificates into `run/pki` the first time, and starts everything in the background. Each process writes its output to a file in `run/`:

~~~bash
bash ops/triage/up.sh
~~~

~~~text
Switchyard is up. Processes:
peer-1 612026
peer-2 612027
peer-3 612028
gateway 612060
probe 612074
importer 612076
healthcheck 612078
Logs and observations are in run/.
~~~

`run/pids` holds the same list, one `name pid` line per process. Most commands below start by reading a process ID from it.

<!-- run: bash ops/triage/up.sh > /dev/null && sleep 5 && grep -q '"status":200' run/probe.jsonl && curl -sf --unix-socket run/peer-1.sock http://metad/status > /dev/null && bash ops/triage/down.sh > /dev/null -->

A first look, twenty seconds in. The probe's last three attempts, the importer's last two seconds, and the gateway log without its per-command lines:

~~~bash
tail -n 3 run/probe.jsonl
tail -n 2 run/importer.jsonl
grep -v "command status" run/gateway.log | tail -n 3
~~~

~~~text
{"attempt":35,"at":"2026-12-22T22:19:18.614407014Z","status":200,"reason":"good","total":4,"good":4,"firing":false}
{"attempt":36,"at":"2026-12-22T22:19:19.190892977Z","status":200,"reason":"good","total":4,"good":4,"firing":false}
{"attempt":37,"at":"2026-12-22T22:19:19.766560914Z","status":200,"reason":"good","total":4,"good":4,"firing":false}
{"at":"22:19:18","sent":173,"statuses":{"200":173},"p50_ms":285.213,"p99_ms":382.126}
{"at":"22:19:19","sent":160,"statuses":{"200":160},"p50_ms":289.249,"p99_ms":383.745}
2026/12/22 22:19:18 http: TLS handshake error from 127.0.0.1:33204: EOF
2026/12/22 22:19:18 http: TLS handshake error from 127.0.0.1:33206: EOF
2026/12/22 22:19:19 http: TLS handshake error from 127.0.0.1:33212: EOF
~~~

The probe is green, the importer is getting `200`s, and the gateway is already logging handshake errors. Nothing here says what to do yet. Where you look next, and in what order, is the triage.

These are the signals the running system gives you. Every one of them is a file or a command; there's no dashboard.

| You want to know | Where it is | Command |
|---|---|---|
| Whether clients are served | The probe's SLI window, one line per attempt | `tail -n 4 run/probe.jsonl` |
| What the importer sees | One line a second: commands sent, status codes, p50 and p99 | `tail -n 3 run/importer.jsonl` |
| What the gateway says | Its log; `command status=` lines are one per command | `grep -v "command status" run/gateway.log \| tail` |
| Which peer leads, at which term | metad's `GET /status` on each peer's Unix socket | `curl -s --unix-socket run/peer-1.sock http://metad/status` |
| When a peer won an election | Its log, one `elected` line per win (no timestamps) | `grep elected run/peer-*.log` |
| How many files a process holds | Its file descriptor table | `ls /proc/$pid/fd \| wc -l` |
| How many it may hold | Its resource limits | `grep "open files" /proc/$pid/limits` |
| What another client would see | `ship-load` with that client's certificate | `bin/ship-load -url https://127.0.0.1:9443/command -ca run/pki/ca.crt -cert run/pki/writer.crt -key run/pki/writer.key -op put -key-prefix check -concurrency 2 -duration 5s` |
| What changes without one process | Pause it, measure, resume it | `kill -STOP $pid`, then `kill -CONT $pid` |

Three of those deserve a closer look, because they show what's going on under the tools you've used so far.

**metad's status endpoint.** Each peer serves `GET /status` on its Unix socket. It's the same socket the gateway sends commands to, so `curl --unix-socket` reaches it with no network involved. The answer is the peer's own view: who it thinks leads, its term, and how far it has applied the log.

~~~bash
for p in 1 2 3; do curl -s --unix-socket run/peer-$p.sock http://metad/status; echo; done
~~~

~~~text
{"ID":1,"Leader":1,"Applied":3319,"Term":1,"Role":"leader"}

{"ID":2,"Leader":1,"Applied":3184,"Term":1,"Role":"follower"}

{"ID":3,"Leader":1,"Applied":3322,"Term":1,"Role":"follower"}

~~~

All three agree on the leader and the term. The term is a counter that goes up by one each time any peer starts an election ([Core 07 lesson 02](../2-core/07-distributed-systems-fundamentals/lessons/02-elect-a-leader-with-a-quorum.md)). A healthy cluster's term stays put for hours. Watch it over a few minutes.

**File descriptors.** Every file, pipe, TCP connection and Unix socket a process has open is a file descriptor: a small number that indexes a table the kernel keeps for that process. `/proc/PID/fd` lists the table, one symbolic link per descriptor, and `/proc/PID/limits` shows how many it may hold. When a process reaches the limit, every call that would create a descriptor fails with `EMFILE`, "too many open files". For a server that includes `accept`, so it can't take new clients, and `socket`, so it can't reach its own upstream. Here's the gateway, twenty seconds in:

~~~bash
gw=$(awk '$1=="gateway"{print $2}' run/pids)
grep "open files" /proc/$gw/limits
ls /proc/$gw/fd | wc -l
ls -l /proc/$gw/fd | grep -c socket:
~~~

~~~text
Max open files            4096                 4096                 files
104
98
~~~

The first number is every descriptor. The second counts the ones that are sockets: links whose target reads `socket:[inode]`. Watch both over a few minutes, too.

**Pausing a process.** `kill -STOP` doesn't kill anything. It asks the kernel to stop scheduling the process, which keeps its memory, its descriptors and its connections. `kill -CONT` lets it run again. It's the quickest way to ask what the system looks like without one component, and then put it back as it was. Pause the importer for no longer than a measurement takes, because its connections stay open while it's stopped.

Leave production running for step 3. `bash ops/triage/down.sh` stops it, and `rm -rf run` before the next `up.sh` gives you a fresh cluster.

## Step 3: Triage it, and write TRIAGE.md

Gather evidence before you decide anything. For each thing that looks wrong, find the measurement that shows it, and ask:

- **Does it take clients down, or only slow them down?** And if it takes them down, how long until it does?
- **Does it cause something else, or make something else worse?** Two problems often turn out to be one problem and its trigger.
- **What does it cost to fix, and what's the risk?** Is it a configuration value, or code you'd need to test? Is there a stopgap that buys time?
- **Is it a problem at all?** A loud log line isn't harm by itself. What's the evidence that a user is affected?
- **Whose is it?** Some fixes belong to another team. You can still mitigate at your boundary.

Then write `TRIAGE.md` at the top of your repository, before you change any code. List what you found, in the order you'd act on it. Each entry is a `## ` heading with its number, one of three actions, and a short name:

- `[fix]`: you'll change the code or the configuration so the problem is gone.
- `[mitigate]`: you'll limit the harm at your boundary. The real fix belongs elsewhere or comes later.
- `[leave]`: you're leaving it alone on purpose. At least one entry must be a `[leave]`, and the first one can't be.

Under each heading, a `Why:` line says why it sits where it does in the order, and an `Evidence:` line is followed by a code block with the commands you ran and what they showed. The gate checks that shape. It can't judge whether your triage is right; the worked one in step 6 is for comparing. An entry for an unrelated system shows the shape:

~~~markdown
## 2. [mitigate] The nightly backup fills the log disk

Why: the disk fills in about six hours and then the service can't write its log, but tonight's backup finishes in two. Moving the logs takes a change request; capping the backup's log level is a flag.

Evidence:

```
$ df -h /var/log
/dev/sdb1   20G   17G  3.0G  85% /var/log
$ du -sh /var/log/backup
11G     /var/log/backup
```
~~~

Commit `TRIAGE.md` before you fix anything. It's your record of what you knew and decided, and comparing it with the worked triage is worth less if it changed after you saw the gate.

## Step 4: Run the gate on the inherited code

The gate checks `TRIAGE.md`, runs the tests, then builds your `metad`, gateway and writer and starts three peers and a gateway of its own on port 19443. It takes the election timeout and the open-file limit from your `ops/triage/switchyard.env`. Then it triggers each problem it expects you to fix, and at the end it runs the Core 08 gate, because a fix mustn't break what you built. Stop your own production first, so the two don't compete for the machine:

~~~bash
bash ops/triage/down.sh
bash "$blueprint/ownership/gate/triage-lab.sh" "$PWD"
~~~

On the inherited code, with no `TRIAGE.md` yet, the lab's own checks print:

~~~text
FAIL  TRIAGE.md: write your triage in TRIAGE.md at the top of your repository, before you fix anything
PASS  gofmt -l . lists nothing
PASS  go vet ./...
PASS  go test -race ./...
      your settings: ELECTION_TICKS=2 GATEWAY_NOFILE=4096
      without the importer: p90 30 ms, so the limit is 122 ms
      writer: 69 commands (200×69), p90 281 ms, p99 304 ms
      reader: 68 commands (200×68), p90 281 ms, p99 289 ms
      importer: 2089 commands (200×2089)
FAIL  noisy client: the writer and reader keep succeeding with p90 under 122 ms while the importer floods
FAIL  elections: a leader that stalls for 100 ms keeps its term (term went from 1 to 48 over 15 stalls)
      gateway open files: 9 at the start, 3860 at the end of the churn, 3756 five seconds after the load stopped
FAIL  file descriptors: the gateway's open files return to where they were after 5 leader changes
~~~

<!-- run: bash "$BLUEPRINT_ROOT/ownership/gate/triage-lab.sh" "$PWD" > triage-gate.out 2>&1; status=$?; { test $status = 1 && test "$(grep -c '^FAIL  ' triage-gate.out)" = 4 && grep -q '^FAIL  TRIAGE.md' triage-gate.out && grep -q '^FAIL  noisy client' triage-gate.out && grep -q '^FAIL  elections' triage-gate.out && grep -q '^FAIL  file descriptors' triage-gate.out; } || { cat triage-gate.out; echo; grep -E '^(PASS|FAIL)  |^      ' triage-gate.out; exit 1; }; rm triage-gate.out -->

After those comes the Core 08 gate, which passes on this code, and then `triage lab failed`.

Put the gate's failures next to your triage. Did you have an entry for each? Is it a `[fix]` or a `[mitigate]`? The gate doesn't check your `[leave]` entries. Leaving something alone is a decision it can't measure.

## Step 5: Fix it

What fixed means here:

- **Leader changes leave nothing behind.** However many times the leader changes under load, the gateway's open files go back to where they were once the load stops.
- **A busy leader that stalls briefly keeps its term.** A 100 ms stall, the length of a slow `fsync` or a garbage-collection pause, doesn't start an election. A leader that has really stopped is still replaced within 3 s.
- **One client can't take everyone else's latency.** While the importer floods the gateway with 48 commands in flight, a writer's and a reader's commands all succeed, and nine in ten finish within four times what they need without the importer. The importer is still served: slowed down, not shut out. The gate uses that 90th percentile rather than the 99th because a laptop's disk can stall once for a few hundred milliseconds in an 8 s window, and one stall would decide a p99 of about 200 commands. A flood moves the whole distribution, so p90 still sees it.
- **The tests would have caught it.** Add a test for each code fix that fails on the inherited commit and passes on yours. Check it by running it against the inherited code: `git stash`, `go test ./internal/edge`, `git stash pop`.

Leave the `[leave]` entries alone. Then run the gate again. A pass looks like:

~~~text
PASS  TRIAGE.md: 5 entries in order (2 left alone on purpose), each with a reason and evidence
PASS  gofmt -l . lists nothing
PASS  go vet ./...
PASS  go test -race ./...
      your settings: ELECTION_TICKS=12 GATEWAY_NOFILE=4096
      without the importer: p90 28 ms, so the limit is 115 ms
      writer: 343 commands (200×343), p90 55 ms, p99 69 ms
      reader: 345 commands (200×345), p90 52 ms, p99 67 ms
      importer: 9651 commands (200×1027 429×8624)
PASS  noisy client: the writer and reader kept succeeding with p90 under 115 ms; the importer was still served
PASS  elections: the leader kept term 1 through 15 stalls of 100 ms, under load
PASS  elections: peer 1 took over at term 2, 405 ms after the leader stopped
      gateway open files: 11 at the start, 61 at the end of the churn, 7 five seconds after the load stopped
PASS  file descriptors: the gateway's open files went back down after 5 leader changes
~~~

That's followed by the Core 08 gate, which must pass too:

~~~text
2026-12-26T23:03:46.920+00:00 TLS rejected missing and untrusted credentials; roles enforced read/write permissions
2026-12-26T23:03:47.308+00:00 baseline: four good observations in the window
2026-12-26T23:03:47.308+00:00 fault: deployed a configuration with an unavailable upstream socket
2026-12-26T23:03:48.437+00:00 alert: firing at attempt 6 (2/4 good)
2026-12-26T23:03:48.444+00:00 diagnosis: TLS and the gateway work; configured upstream socket is missing
2026-12-26T23:03:48.457+00:00 rollback: restored the saved upstream configuration
2026-12-26T23:03:49.838+00:00 recovery: alert cleared and the original value was readable (3/4 good)
2026-12-26T23:03:49.840+00:00 privacy: gateway, probe, and peer logs omitted the synthetic key, value, and private-key material
2026-12-26T23:03:55.448+00:00 TLS rejected missing and untrusted credentials; roles enforced read/write permissions
2026-12-26T23:03:55.840+00:00 baseline: four good observations in the window
2026-12-26T23:03:55.840+00:00 fault: deployed a configuration with an unavailable upstream socket
FAIL failed HTTP probes never triggered the alert
negative control: caught the probe that dropped failed attempts
triage lab passed
~~~

The `FAIL failed HTTP probes` line is the Core 08 gate's negative control: a deliberately broken probe it expects to fail. [Core 08's gate page](../2-core/08-shipping-safely/gate/README.md) explains it.

`git diff main` now shows the inherited changes with your fixes. Commit them on the branch. Your `TRIAGE.md` stays as you wrote it in step 3.

Before you call it done, run production once more with your fixes, `rm -rf run && bash ops/triage/up.sh`, and watch the signals from step 2 for ten minutes. The gate checks three things; owning the system means checking that the whole of it behaves.

### If it goes wrong

| Symptom | Likely cause | What to check |
|---|---|---|
| `file descriptors` fails, and the open files grow by a few dozen | Some answers the gateway doesn't use are still never closed | Every path through the loop that receives a response: which ones close its body? |
| `noisy client` fails, and the writer got `429`s | Your limit is shared by every client, so the importer uses it all | Whose commands count against whose limit? |
| `noisy client` fails, and the importer got no `200`s | The importer is refused outright | The importer is a real client with a real job. Slow it down; don't shut it out |
| `noisy client` fails on p90 alone | The importer can still have too many commands in flight | Every command in flight at the leader queues ahead of the writer's. How many does the importer need for its throughput? Measure it |
| `elections` fails: the term moved during the stalls | The election timeout is still too close to the heartbeat | How many heartbeats can a follower miss before it campaigns? Raft needs that well above one |
| `elections` fails: no peer took over within 3 s | The timeout is now too long | The same setting decides how long clients wait when a leader really dies |
| The gate shows `ELECTION_TICKS` you didn't expect | It reads your `ops/triage/switchyard.env` | `bash -c 'source ops/triage/switchyard.env; echo $ELECTION_TICKS'` |

## Step 6: Compare with a worked triage

Compare only after your own `TRIAGE.md` is committed. Note where your order differs, and why. Two owners can order the same problems differently and both be right, as long as each can say what the order costs.

<details>
<summary>Compare with a worked triage</summary>

**Triage: Switchyard, first day as owner**

Root cause, written 25 minutes after `up.sh`: the gateway runs out of file descriptors about three minutes after it starts, and from then on every command gets `503`, the probe's included. It leaks one connection to a peer each time a follower answers `409`, because it moves on to the next peer without closing the answer. Followers answer `409` to every command during an election, and `ELECTION_TICKS=2` puts the election timeout below the heartbeat interval, so elections come in bursts of dozens. A leak that would take weeks with a steady leader takes minutes. Restarting the gateway, as the last person on call did, frees the descriptors and starts the clock again.

#### 1. [fix] The gateway leaks a peer connection on every 409 (internal/edge/gateway.go:67)

Why: it's the only problem here that takes clients down, and it takes all of them down: the probe, the writers, the importer. The other two slow clients. It also outlives the other fixes: with a sane election timeout, every deploy or crash of a peer is still a leader change, and every leader change still leaks. Until the fix ships, restarting the gateway is the stopgap. It buys minutes now, and longer once entry 2 is done.

Evidence: the open files stay flat while the term stays put, and jump every time it moves, until they reach the limit:

```
$ gw=$(awk '$1=="gateway"{print $2}' run/pids)
$ grep "open files" /proc/$gw/limits
Max open files            4096                 4096                 files
$ # every 30 s: open files, peer 1's term, elected lines in all peer logs
22:19:32 open_files=119 "Term":29 elected_lines=28
22:20:02 open_files=116 "Term":29 elected_lines=28
22:20:32 open_files=116 "Term":29 elected_lines=28
22:21:02 open_files=1811 "Term":60 elected_lines=39
22:21:32 open_files=3693 "Term":87 elected_lines=50
22:22:02 open_files=4096 "Term":314 elected_lines=263
```

Almost all of them are Unix sockets, which the gateway only opens to the peers:

```
$ ls -l /proc/$gw/fd | grep -o "socket:" | wc -l
4090
$ ss -xp | grep -c "pid=$gw,"
4040
```

And then nothing gets through:

```
$ grep -c "too many open files" run/gateway.log
40
$ grep -m 1 "too many open files" run/gateway.log
2026/12/22 22:21:40 http: Accept error: accept tcp 127.0.0.1:9443: accept4: too many open files; retrying in 5ms
$ tail -n 1 run/probe.jsonl
{"attempt":381,"at":"2026-12-22T22:22:12.606357267Z","status":503,"reason":"http","total":4,"good":0,"firing":true}
$ tail -n 1 run/importer.jsonl
{"at":"22:22:11","sent":13361,"statuses":{"503":13361},"p50_ms":2.604,"p99_ms":14.247}
```

The code: on `409`, `continue` skips the `defer res.Body.Close()` below it. Go's HTTP client puts a connection back in its pool only once the body has been read to the end and closed; until then the connection, and its descriptor, belong to the response nobody will touch again.

Fix: drain and close the body before trying the next peer, and add a test whose fake peers count how many bodies are closed, which fails on the inherited code. Verify: the open files after several forced leader changes under load match the count before.

#### 2. [fix] The election timeout is shorter than the heartbeat interval (ops/triage/switchyard.env:2)

Why: it's what turns a slow leak into a fast one, and each election also bounces every command in flight back to the gateway with a `409`. It's second because fixing it alone leaves the leak waiting for the next leader change. In practice I'd ship it in the first ten minutes, right after restarting the gateway: it's one configuration value with a known-good default, so it's the cheapest, lowest-risk change on this list.

Evidence: the term went from 1 to 314 in under three minutes, and the `elected` lines in the peers' logs went from 50 to 263 in the last 30 s of that, when the gateway stopped passing commands on. With no commands to replicate, the leader sends only heartbeats, and a heartbeat every 3 ticks can't beat a timeout of 2 or 3:

```
$ grep -n "ELECTION_TICKS" ops/triage/switchyard.env
2:ELECTION_TICKS=2              # metad -election-ticks (25 ms each); lowered for faster failover
$ grep -n "HeartbeatTicks = \|n.deadline = " internal/raft/node.go
40:const HeartbeatTicks = 3
84:	n.deadline = n.election + n.rng.Intn(n.election)
$ for p in 1 2 3; do curl -s --unix-socket run/peer-$p.sock http://metad/status; echo; done
{"ID":1,"Leader":1,"Applied":3319,"Term":1,"Role":"leader"}
...
```

Fix: back to 12 ticks, which makes a follower wait 300 to 575 ms, four to seven missed heartbeats. Failover stays under a second, so the reason for lowering it still holds: the gate measured 339 ms from a stopped leader to a new one.

#### 3. [mitigate] The importer's 48 commands in flight slow every other client (internal/edge/gateway.go:37)

Why: it slows the writers by about fifteen times while it runs, but they still succeed, so it comes after the two that take clients down. The real fix is the importer's: a nightly job has hours to finish, and it doesn't need 48 commands in flight to do it. That's its owner's change to make. At my boundary, I can stop one client from filling the leader's queue: a limit on commands in flight per client identity, with `429` and `Retry-After` past it.

Evidence: the writer, measured with `ship-load`, with the importer running and then paused with `SIGSTOP`:

```
$ imp=$(awk '$1=="importer"{print $2}' run/pids)
importer running:
{"at":"22:19:21","sent":7,"statuses":{"200":7},"p50_ms":316.909,"p99_ms":340.109}
{"at":"22:19:22","sent":6,"statuses":{"200":6},"p50_ms":275.169,"p99_ms":320.859}
$ kill -STOP $imp
importer paused:
{"at":"22:19:29","sent":133,"statuses":{"200":133},"p50_ms":14.225,"p99_ms":20.374}
{"at":"22:19:30","sent":137,"statuses":{"200":137},"p50_ms":13.755,"p99_ms":23.624}
$ kill -CONT $imp
```

Fix: four commands in flight per identity. It isn't free: in the gate the importer completed about 100 commands a second, down from about 200 with 48 in flight, while the writer's p90 stayed under 60 ms. That's the trade I'd make: the import finishes later, and nobody else is fifteen times slower. Then a ticket for the importer's owner to choose how many it needs in flight, and to honour `Retry-After`.

#### 4. [leave] TLS handshake errors fill the gateway log

Why: they're the load balancer's health check, which opens a TCP connection twice a second and closes it without starting TLS. No client is affected. The handoff note suspected them because they're loud and new, not because anything links them to the failures: they arrive at the same rate whether the system is healthy or not. Silencing the server's error log would hide the handshake failures the change was made to show, such as an expired client certificate. The right fix is an HTTPS health check, and that's the load balancer owner's change. A ticket, not today.

Evidence:

```
$ grep -c "TLS handshake error" run/gateway.log
64
$ grep -m 2 "TLS handshake error" run/gateway.log
2026/12/22 22:19:00 http: TLS handshake error from 127.0.0.1:49992: EOF
2026/12/22 22:19:00 http: TLS handshake error from 127.0.0.1:50000: EOF
$ grep -n "dev/tcp" ops/triage/up.sh
55:  (exec 3<>"/dev/tcp/${GATEWAY_ADDR%:*}/${GATEWAY_ADDR#*:}") 2>/dev/null || true
```

#### 5. [leave] The gateway logs no latency

Why: it's a real gap. It's why the handoff had no numbers, and why I had to measure entry 3 with `ship-load`. But adding a metric doesn't help any client today, and changing the gateway's hot path while it's failing adds risk to the one change that matters. It goes on the list for after the incident: a duration on each command's log line, then a histogram.

Evidence: one line per command, with a status and nothing else:

```
$ grep -m 3 "command status" run/gateway.log
2026/12/22 22:18:59 command status=200
2026/12/22 22:18:59 command status=200
2026/12/22 22:18:59 command status=200
$ grep -c "command status" run/gateway.log
4933
```

</details>

## What you practised

- Taking over a system mid-flight: separating what takes clients down from what slows them, and both from what only looks bad.
- Finding evidence with what every Linux machine has: `/proc/PID/fd` and `/proc/PID/limits`, a status endpoint over a Unix socket, `kill -STOP` and `kill -CONT` to remove one component and put it back.
- Seeing how two problems combine: a trigger that's harmless alone and a leak that's slow alone, together taking the gateway down within minutes.
- Writing a decision down before acting, including what you'll leave alone and why, and then fixing to a measurable bar.

Next: back to [Production ownership](README.md) for the incident tabletop, if you haven't done it.
