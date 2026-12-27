// Command triage is the owner triage lab's driver. It runs against a
// Switchyard that triage-lab.sh started from your code, and triggers each
// fault you were asked to fix:
//
//   - noisy: the importer floods the gateway with 48 commands in flight while
//     a writer and a reader work normally. The writer and reader must keep
//     succeeding, nine in ten within four times what they need without the
//     importer, and the importer must still be served.
//   - elections: the leader stalls for 100 ms 15 times, like a slow fsync or
//     a GC pause, while the importer and a writer keep it busy. The term must
//     not move. Then the leader stops for real, and another peer must take
//     over within 3 s.
//   - fds: five leader changes under load. Afterwards the gateway must hold
//     no more open files than when the driver started.
//
// It prints a PASS or FAIL line per check and exits 1 if any failed.
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type cluster struct {
	url     string
	pki     string
	gateway int
	socks   []string
	pids    []int
	status  []*http.Client
}

type peerStatus struct {
	ID, Leader, Term int
	Role             string
}

type result struct {
	status  int
	elapsed time.Duration
}

type tally struct {
	mu      sync.Mutex
	results []result
}

func (t *tally) add(r result) {
	t.mu.Lock()
	t.results = append(t.results, r)
	t.mu.Unlock()
}

func (t *tally) summary() (n int, statuses map[int]int, p90, p99 time.Duration) {
	t.mu.Lock()
	defer t.mu.Unlock()
	statuses = map[int]int{}
	var times []time.Duration
	for _, r := range t.results {
		statuses[r.status]++
		times = append(times, r.elapsed)
	}
	slices.Sort(times)
	if len(times) > 0 {
		p90 = times[int(0.90*float64(len(times)-1))]
		p99 = times[int(0.99*float64(len(times)-1))]
	}
	return len(t.results), statuses, p90, p99
}

func describe(statuses map[int]int) string {
	var keys []int
	for k := range statuses {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	var parts []string
	for _, k := range keys {
		name := strconv.Itoa(k)
		if k == 0 {
			name = "error"
		}
		parts = append(parts, fmt.Sprintf("%s×%d", name, statuses[k]))
	}
	return strings.Join(parts, " ")
}

var failed bool

func pass(format string, a ...any) { fmt.Printf("PASS  "+format+"\n", a...) }
func fail(format string, a ...any) {
	fmt.Printf("FAIL  "+format+"\n", a...)
	failed = true
}
func note(format string, a ...any) { fmt.Printf("      "+format+"\n", a...) }

func (c *cluster) client(identity string) (*http.Client, error) {
	pool := x509.NewCertPool()
	ca, err := os.ReadFile(filepath.Join(c.pki, "ca.crt"))
	if err != nil || !pool.AppendCertsFromPEM(ca) {
		return nil, fmt.Errorf("reading %s/ca.crt: %v", c.pki, err)
	}
	pair, err := tls.LoadX509KeyPair(filepath.Join(c.pki, identity+".crt"), filepath.Join(c.pki, identity+".key"))
	if err != nil {
		return nil, err
	}
	cfg := &tls.Config{RootCAs: pool, Certificates: []tls.Certificate{pair}, MinVersion: tls.VersionTLS13}
	return &http.Client{Transport: &http.Transport{TLSClientConfig: cfg, MaxIdleConnsPerHost: 64}}, nil
}

// load sends commands from n workers until ctx ends.
func (c *cluster) load(ctx context.Context, wg *sync.WaitGroup, client *http.Client, op, prefix string, n int, t *tally) {
	for w := range n {
		wg.Go(func() {
			for i := 0; ctx.Err() == nil; i++ {
				cmd := map[string]string{"Op": op, "Key": prefix}
				if op == "put" {
					cmd = map[string]string{"Op": op, "Key": fmt.Sprintf("%s-%d-%d", prefix, w, i), "Value": "v"}
				}
				body, _ := json.Marshal(cmd)
				start := time.Now()
				rctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
				req, _ := http.NewRequestWithContext(rctx, http.MethodPost, c.url, bytes.NewReader(body))
				req.Header.Set("Content-Type", "application/json")
				res, err := client.Do(req)
				status := 0
				if err == nil {
					io.Copy(io.Discard, res.Body)
					res.Body.Close()
					status = res.StatusCode
				}
				cancel()
				if ctx.Err() == nil || status != 0 {
					t.add(result{status, time.Since(start)})
				}
				if status == http.StatusTooManyRequests {
					// Even a pushy client pauses when told no; without this the
					// gate would measure CPU spent refusing, not fairness.
					time.Sleep(50 * time.Millisecond)
				}
			}
		})
	}
}

func (c *cluster) peer(i int) (peerStatus, error) {
	var s peerStatus
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://metad/status", nil)
	res, err := c.status[i].Do(req)
	if err != nil {
		return s, err
	}
	defer res.Body.Close()
	if res.StatusCode != http.StatusOK {
		return s, fmt.Errorf("status %d", res.StatusCode)
	}
	return s, json.NewDecoder(res.Body).Decode(&s)
}

// leader returns the index and term of the peer that says it leads, waiting
// up to d. A deposed leader can still say so until it hears of the new term,
// so the highest term wins. skip names a peer to ignore (one that is stopped).
func (c *cluster) leader(d time.Duration, skip int) (int, int, error) {
	deadline := time.Now().Add(d)
	for time.Now().Before(deadline) {
		lead, term := -1, 0
		for i := range c.socks {
			if i == skip {
				continue
			}
			if s, err := c.peer(i); err == nil && s.Role == "leader" && s.Term > term {
				lead, term = i, s.Term
			}
		}
		if lead >= 0 {
			return lead, term, nil
		}
		time.Sleep(25 * time.Millisecond)
	}
	return -1, 0, errors.New("no peer reported itself leader")
}

// highestTerm is the highest term any peer reports. Every campaign raises
// it, including one that loses.
func (c *cluster) highestTerm() int {
	term := 0
	for i := range c.socks {
		if s, err := c.peer(i); err == nil && s.Term > term {
			term = s.Term
		}
	}
	return term
}

func fds(pid int) int {
	entries, err := os.ReadDir(fmt.Sprintf("/proc/%d/fd", pid))
	if err != nil {
		return -1
	}
	return len(entries)
}

func (c *cluster) seed(writer *http.Client) error {
	body := []byte(`{"Op":"put","Key":"triage-read","Value":"ok"}`)
	for range 50 {
		res, err := writer.Post(c.url, "application/json", bytes.NewReader(body))
		if err == nil {
			io.Copy(io.Discard, res.Body)
			res.Body.Close()
			if res.StatusCode == http.StatusOK {
				return nil
			}
		}
		time.Sleep(200 * time.Millisecond)
	}
	return errors.New("the writer couldn't store a key through the gateway")
}

func (c *cluster) noisy(importer, writer, reader *http.Client) {
	// The writer and the reader, for a while.
	others := func(d time.Duration) (writes, reads *tally) {
		writes, reads = new(tally), new(tally)
		ctx, stop := context.WithTimeout(context.Background(), d)
		defer stop()
		var wg sync.WaitGroup
		c.load(ctx, &wg, writer, "put", "triage-write", 2, writes)
		c.load(ctx, &wg, reader, "get", "triage-read", 2, reads)
		wg.Wait()
		return writes, reads
	}
	// First without the importer. A command costs a sync, and one disk needs ten
	// times as long for that as another. So the limit is a multiple of what these
	// two get on this machine when they're alone.
	quietWrites, quietReads := others(4 * time.Second)
	_, _, writeTime, _ := quietWrites.summary()
	_, _, readTime, _ := quietReads.summary()
	quiet := max(writeTime, readTime)
	limit := 4 * quiet

	ctx, stop := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	var flood tally
	c.load(ctx, &wg, importer, "put", "flood", 48, &flood)
	time.Sleep(2 * time.Second)
	writes, reads := others(8 * time.Second)
	stop()
	wg.Wait()

	// p90, not p99: in an 8 s window a laptop disk can stall once for a few
	// hundred milliseconds, and that one stall would decide a p99 of about 200
	// commands. A flood moves the whole distribution, so p90 still sees it.
	note("without the importer: p90 %d ms, so the limit is %d ms", quiet.Milliseconds(), limit.Milliseconds())
	fn, fs, _, _ := flood.summary()
	ok := true
	for _, x := range []struct {
		name string
		t    *tally
	}{{"writer", writes}, {"reader", reads}} {
		n, s, p90, p99 := x.t.summary()
		line := fmt.Sprintf("%s: %d commands (%s), p90 %d ms, p99 %d ms", x.name, n, describe(s), p90.Milliseconds(), p99.Milliseconds())
		if n == 0 || s[200] != n || p90 > limit {
			ok = false
		}
		note("%s", line)
	}
	note("importer: %d commands (%s)", fn, describe(fs))
	if !ok {
		fail("noisy client: the writer and reader keep succeeding with p90 under %d ms while the importer floods", limit.Milliseconds())
		return
	}
	if fs[200] < 20 {
		fail("noisy client: the importer is still served while it floods (it got %d successes; slow it down, don't shut it out)", fs[200])
		return
	}
	pass("noisy client: the writer and reader kept succeeding with p90 under %d ms; the importer was still served", limit.Milliseconds())
}

func (c *cluster) elections(importer, writer *http.Client) {
	// Production load: the leader is busy writing while it stalls.
	ctx, stop := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	var writes tally
	c.load(ctx, &wg, importer, "put", "triage-import", 48, &writes)
	c.load(ctx, &wg, writer, "put", "triage-steady", 2, &writes)
	defer func() { stop(); wg.Wait() }()

	const stalls = 15
	lead, _, err := c.leader(3*time.Second, -1)
	if err != nil {
		fail("elections: %v", err)
		return
	}
	term := c.highestTerm()
	for range stalls {
		if now, _, err := c.leader(time.Second, -1); err == nil {
			lead = now // after an election, stall the new leader
		}
		syscall.Kill(c.pids[lead], syscall.SIGSTOP)
		time.Sleep(100 * time.Millisecond)
		syscall.Kill(c.pids[lead], syscall.SIGCONT)
		time.Sleep(900 * time.Millisecond)
	}
	lead, _, err = c.leader(3*time.Second, -1)
	now := c.highestTerm()
	switch {
	case err != nil:
		fail("elections: after the stalls, %v", err)
		return
	case now != term:
		fail("elections: a leader that stalls for 100 ms keeps its term (term went from %d to %d over %d stalls)", term, now, stalls)
		return
	}
	pass("elections: the leader kept term %d through %d stalls of 100 ms, under load", term, stalls)

	syscall.Kill(c.pids[lead], syscall.SIGSTOP)
	start := time.Now()
	next, nterm, err := c.leader(5*time.Second, lead)
	took := time.Since(start)
	syscall.Kill(c.pids[lead], syscall.SIGCONT)
	if err != nil || took > 3*time.Second {
		fail("elections: another peer leads within 3 s of the leader stopping (took %.1f s, %v)", took.Seconds(), err)
		return
	}
	pass("elections: peer %d took over at term %d, %d ms after the leader stopped", next+1, nterm, took.Milliseconds())
	time.Sleep(time.Second)
}

// leaks compares the gateway's open files with before, the number at the start.
// Not with the number just before the churn: a gateway that leaked up to its
// limit in the checks before this one has nothing left to leak.
func (c *cluster) leaks(importer, writer, reader *http.Client, before int) {
	if _, _, err := c.leader(3*time.Second, -1); err != nil {
		fail("file descriptors: %v", err)
		return
	}
	ctx, stop := context.WithCancel(context.Background())
	var wg sync.WaitGroup
	var t tally
	c.load(ctx, &wg, importer, "put", "churn", 48, &t)
	c.load(ctx, &wg, writer, "put", "churn-w", 2, &t)
	c.load(ctx, &wg, reader, "get", "triage-read", 2, &t)
	changes := 0
	for range 5 {
		lead, _, err := c.leader(3*time.Second, -1)
		if err != nil {
			break
		}
		syscall.Kill(c.pids[lead], syscall.SIGSTOP)
		_, _, err = c.leader(3*time.Second, lead)
		time.Sleep(300 * time.Millisecond)
		syscall.Kill(c.pids[lead], syscall.SIGCONT)
		if err == nil {
			changes++
		}
		time.Sleep(1500 * time.Millisecond)
	}
	peak := fds(c.gateway)
	stop()
	wg.Wait()
	time.Sleep(5 * time.Second) // longer than metad's 3 s idle timeout
	after := fds(c.gateway)
	note("gateway open files: %d at the start, %d at the end of the churn, %d five seconds after the load stopped", before, peak, after)
	if changes < 3 {
		fail("file descriptors: the gate forced at least 3 leader changes (it managed %d)", changes)
		return
	}
	if after < 0 || after > before+16 {
		fail("file descriptors: the gateway's open files return to where they were after %d leader changes", changes)
		return
	}
	pass("file descriptors: the gateway's open files went back down after %d leader changes", changes)
}

func run() error {
	url := flag.String("url", "", "gateway command URL")
	pki := flag.String("pki", "", "directory with ca.crt and the importer, writer and reader certificates")
	gateway := flag.Int("gateway-pid", 0, "gateway process ID")
	socks := flag.String("peers", "", "the three peers' Unix sockets, comma-separated, in ID order")
	pids := flag.String("peer-pids", "", "the three peers' process IDs, comma-separated, in ID order")
	flag.Parse()
	c := &cluster{url: *url, pki: *pki, gateway: *gateway, socks: strings.Split(*socks, ",")}
	for _, p := range strings.Split(*pids, ",") {
		n, err := strconv.Atoi(p)
		if err != nil {
			return fmt.Errorf("bad -peer-pids: %v", err)
		}
		c.pids = append(c.pids, n)
	}
	if c.url == "" || c.pki == "" || c.gateway == 0 || len(c.socks) != 3 || len(c.pids) != 3 {
		return errors.New("supply -url, -pki, -gateway-pid, -peers and -peer-pids")
	}
	for _, sock := range c.socks {
		c.status = append(c.status, &http.Client{Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "unix", sock)
			},
		}})
	}
	importer, err := c.client("importer")
	if err != nil {
		return err
	}
	writer, err := c.client("writer")
	if err != nil {
		return err
	}
	reader, err := c.client("reader")
	if err != nil {
		return err
	}
	if err := c.seed(writer); err != nil {
		return err
	}
	before := fds(c.gateway)
	c.noisy(importer, writer, reader)
	c.elections(importer, writer)
	c.leaks(importer, writer, reader, before)
	return nil
}

func main() {
	if err := run(); err != nil {
		fmt.Println("FAIL  " + err.Error())
		os.Exit(1)
	}
	if failed {
		os.Exit(1)
	}
}
