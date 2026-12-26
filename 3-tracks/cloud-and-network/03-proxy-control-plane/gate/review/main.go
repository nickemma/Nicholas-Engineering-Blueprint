// Command review is the Cloud and Network 03 review lab's driver. It starts
// two origins and your proxy in managed mode, keeps a stream open on the
// proxy's tenants.sock, and sends it whole tenant tables: a good one, one with
// a single bad route, an old one that arrives late, a steady series while it
// measures request latency, and a fast burst while it watches the proxy's
// memory. It reads the proxy's
// "tenants: generation N applied" log lines to know what was applied, and
// asks the proxy itself, through /t/<tenant>/, where each tenant goes. It
// prints one line per check and exits 1 if any check fails.
package main

import (
	"bufio"
	"flag"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	tenantCount = 50_000
	sample      = 1_000 // tenants probed after each change
	badTenant   = tenantCount / 2
)

var failed bool

func pass(format string, args ...any) { fmt.Printf("PASS  "+format+"\n", args...) }
func fail(format string, args ...any) {
	failed = true
	fmt.Printf("FAIL  "+format+"\n", args...)
}
func detail(format string, args ...any) { fmt.Printf("      "+format+"\n", args...) }

func tenant(i int) string { return fmt.Sprintf("t-%05d", i) }

// table is one tenant table as the proxy reads it: one JSON line. In layout
// "even", tenant i goes to origin i%2; in "odd", to the other one. bad, if not
// negative, gives that tenant origin 7, which doesn't exist. The routes are
// built once per layout, so the driver can send tables as fast as the socket
// takes them, as a control plane replaying its backlog would.
func table(generation uint64, layout string, bad int) []byte {
	key := fmt.Sprintf("%s/%d", layout, bad)
	routes, ok := built[key]
	if !ok {
		var b strings.Builder
		for i := range tenantCount {
			if i > 0 {
				b.WriteByte(',')
			}
			fmt.Fprintf(&b, `{"tenant":"%s","origin":%d}`, tenant(i), want(layout, i, bad))
		}
		routes = b.String()
		built[key] = routes
	}
	return fmt.Appendf(nil, `{"generation":%d,"routes":[%s]}`+"\n", generation, routes)
}

var built = map[string]string{}

func want(layout string, i, bad int) int {
	switch {
	case i == bad:
		return 7
	case layout == "even":
		return i % 2
	default:
		return (i + 1) % 2
	}
}

// ---------------------------------------------------------------- the proxy

type proxy struct {
	cmd    *exec.Cmd
	addr   string
	sock   string // tenants.sock
	stream net.Conn

	mu      sync.Mutex
	applied map[uint64]bool
	logs    []string
	changed chan struct{} // closed and replaced on every log line
}

func start(binary, dir string, origins [2]string) (*proxy, error) {
	p := &proxy{applied: map[uint64]bool{}, changed: make(chan struct{})}
	p.cmd = exec.Command(binary, "managed", "127.0.0.1:0", origins[0], origins[1], filepath.Join(dir, "admin.sock"))
	// If the driver dies, so does the proxy.
	p.cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
	out, err := p.cmd.StdoutPipe()
	if err != nil {
		return nil, err
	}
	errs, err := p.cmd.StderrPipe()
	if err != nil {
		return nil, err
	}
	if err := p.cmd.Start(); err != nil {
		return nil, err
	}
	first := make(chan string, 1)
	go func() {
		line, _ := bufio.NewReader(out).ReadString('\n')
		first <- strings.TrimSpace(line)
		_, _ = io.Copy(io.Discard, out)
	}()
	applied := regexp.MustCompile(`^tenants: generation (\d+) applied`)
	go func() {
		lines := bufio.NewScanner(errs)
		lines.Buffer(make([]byte, 64*1024), 1<<20)
		for lines.Scan() {
			p.mu.Lock()
			p.logs = append(p.logs, lines.Text())
			if m := applied.FindStringSubmatch(lines.Text()); m != nil {
				g, _ := strconv.ParseUint(m[1], 10, 64)
				p.applied[g] = true
			}
			close(p.changed)
			p.changed = make(chan struct{})
			p.mu.Unlock()
		}
	}()
	select {
	case line := <-first:
		addr, ok := strings.CutPrefix(line, "listening ")
		if !ok {
			p.stop()
			return nil, fmt.Errorf("the proxy printed %q instead of its address", line)
		}
		p.addr = addr
	case <-time.After(10 * time.Second):
		p.stop()
		return nil, fmt.Errorf("the proxy didn't print its address within 10 s")
	}
	sock := filepath.Join(dir, "tenants.sock")
	p.sock = sock
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if p.stream, err = net.Dial("unix", sock); err == nil {
			return p, nil
		}
		if time.Now().After(deadline) {
			p.stop()
			return nil, fmt.Errorf("nothing accepted connections on %s within 5 s: %v", sock, err)
		}
	}
}

func (p *proxy) stop() {
	if p.stream != nil {
		p.stream.Close()
	}
	_ = p.cmd.Process.Kill()
	_ = p.cmd.Wait()
}

func (p *proxy) send(line []byte) error {
	_ = p.stream.SetWriteDeadline(time.Now().Add(30 * time.Second))
	_, err := p.stream.Write(line)
	return err
}

// mark is the number of log lines so far, for waitLogFrom.
func (p *proxy) mark() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.logs)
}

// waitLog waits until a log line matches, and returns it.
func (p *proxy) waitLog(match func(string) bool, limit time.Duration) (string, bool) {
	return p.waitLogFrom(0, match, limit)
}

// waitLogFrom is waitLog, looking only at lines from line seen on.
func (p *proxy) waitLogFrom(seen int, match func(string) bool, limit time.Duration) (string, bool) {
	deadline := time.After(limit)
	for {
		p.mu.Lock()
		for ; seen < len(p.logs); seen++ {
			if match(p.logs[seen]) {
				line := p.logs[seen]
				p.mu.Unlock()
				return line, true
			}
		}
		changed := p.changed
		p.mu.Unlock()
		select {
		case <-changed:
		case <-deadline:
			return "", false
		}
	}
}

func (p *proxy) waitApplied(generation uint64, limit time.Duration) bool {
	// waitLog calls match with p.mu held, so reading p.applied is safe.
	_, ok := p.waitLog(func(string) bool { return p.applied[generation] }, limit)
	return ok
}

// rss is the proxy's resident memory in KiB, from /proc.
func (p *proxy) rss() int {
	data, err := os.ReadFile(fmt.Sprintf("/proc/%d/status", p.cmd.Process.Pid))
	if err != nil {
		return 0
	}
	for line := range strings.Lines(string(data)) {
		if rest, ok := strings.CutPrefix(line, "VmRSS:"); ok {
			kib, _ := strconv.Atoi(strings.Fields(rest)[0])
			return kib
		}
	}
	return 0
}

// ---------------------------------------------------------------- origins and requests

// origin answers every request with its own number, so a response says
// which origin the proxy chose.
func origin(n int) (string, error) {
	l, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		return "", err
	}
	go http.Serve(l, http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		fmt.Fprint(w, n)
	}))
	return l.Addr().String(), nil
}

var client = &http.Client{
	Timeout:   5 * time.Second,
	Transport: &http.Transport{MaxIdleConnsPerHost: 16, Proxy: nil},
}

// route asks the proxy where tenant i goes: 0 or 1, or -1 for "no route".
func route(addr string, i int) (int, error) {
	resp, err := client.Get(fmt.Sprintf("http://%s/t/%s/x", addr, tenant(i)))
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	switch {
	case resp.StatusCode == http.StatusNotFound:
		return -1, nil
	case resp.StatusCode != http.StatusOK:
		return 0, fmt.Errorf("tenant %s: HTTP %d %q", tenant(i), resp.StatusCode, body)
	}
	return strconv.Atoi(string(body))
}

// probe asks the proxy about sample tenants spread across the table and
// describes every one that isn't routed as layout says.
type probeResult struct {
	asked, right, other, none int
	firstWrong, lastWrong     int
	err                       error
}

func probe(addr, layout string) probeResult {
	r := probeResult{firstWrong: -1}
	for k := range sample {
		i := k * tenantCount / sample
		got, err := route(addr, i)
		if err != nil {
			r.err = err
			return r
		}
		r.asked++
		switch got {
		case want(layout, i, -1):
			r.right++
			continue
		case -1:
			r.none++
		default:
			r.other++
		}
		if r.firstWrong < 0 {
			r.firstWrong = i
		}
		r.lastWrong = i
	}
	return r
}

func (r probeResult) String() string {
	if r.err != nil {
		return fmt.Sprintf("after %d sampled tenants: %v", r.asked, r.err)
	}
	return fmt.Sprintf("%d of %d sampled tenants routed as expected, %d to the other origin, %d with no route", r.right, r.asked, r.other, r.none)
}

// latencies sends requests at a fixed rate until stop is closed and returns
// how long each took. Errors count as 5 s, the client's timeout.
func latencies(addr string, rate int, stop <-chan struct{}) []time.Duration {
	var mu sync.Mutex
	var out []time.Duration
	var wg sync.WaitGroup
	tick := time.NewTicker(time.Second / time.Duration(rate))
	defer tick.Stop()
	for {
		select {
		case <-stop:
			wg.Wait()
			return out
		case <-tick.C:
			wg.Add(1)
			go func() {
				defer wg.Done()
				began := time.Now()
				_, err := route(addr, rand.IntN(tenantCount))
				took := time.Since(began)
				if err != nil {
					took = 5 * time.Second
				}
				mu.Lock()
				out = append(out, took)
				mu.Unlock()
			}()
		}
	}
}

func p99(d []time.Duration) time.Duration {
	if len(d) == 0 {
		return 0
	}
	slices.Sort(d)
	return d[len(d)*99/100]
}

func ms(d time.Duration) string { return fmt.Sprintf("%.1f ms", float64(d.Microseconds())/1000) }

// ---------------------------------------------------------------- the checks

func main() { os.Exit(run()) }

// run does the checks and returns the exit status. It returns rather than
// calling os.Exit, so the deferred stop always ends the proxy.
func run() int {
	binary := flag.String("proxy", "", "your switchyard-edge binary")
	work := flag.String("work", "", "a scratch directory")
	flag.Parse()
	if *binary == "" || *work == "" {
		fmt.Fprintln(os.Stderr, "usage: review -proxy BINARY -work DIR")
		return 2
	}
	dir := filepath.Join(*work, "sockets")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	var origins [2]string
	for n := range origins {
		addr, err := origin(n)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 1
		}
		origins[n] = addr
	}
	p, err := start(*binary, dir, origins)
	if err != nil {
		fail("the proxy starts in managed mode and listens on tenants.sock")
		detail("%v", err)
		return 1
	}
	defer p.stop()
	gen := uint64(0)
	next := func() uint64 { gen++; return gen }

	// 1. A good table.
	good := next()
	if err := p.send(table(good, "even", -1)); err != nil || !p.waitApplied(good, 15*time.Second) {
		fail("a table of %d tenants is applied", tenantCount)
		detail("no \"tenants: generation %d applied\" line within 15 s (send: %v)", good, err)
		return 1
	}
	if r := probe(p.addr, "even"); r.err != nil || r.right != r.asked {
		fail("a table of %d tenants is applied", tenantCount)
		detail("%v", r)
		return 1
	}
	pass("a table of %d tenants is applied, and the proxy routes each sampled tenant as it says", tenantCount)

	// 2. A bad route in the middle of the next table.
	bad := next()
	rejected := func(l string) bool {
		return strings.Contains(l, "rejected") && strings.Contains(l, fmt.Sprintf("generation %d", bad))
	}
	if err := p.send(table(bad, "odd", badTenant)); err != nil {
		fail("a table with one bad route is rejected, and the last good table keeps serving")
		detail("sending it: %v", err)
	} else if line, ok := p.waitLog(rejected, 15*time.Second); !ok {
		fail("a table with one bad route is rejected, and the last good table keeps serving")
		detail("no \"tenants: ... generation %d ... rejected\" line within 15 s for a table whose tenant %s has origin 7", bad, tenant(badTenant))
	} else if r := probe(p.addr, "even"); r.err != nil || r.right != r.asked {
		fail("a table with one bad route is rejected, and the last good table keeps serving")
		detail("the proxy logged %q", line)
		detail("then: %v", r)
		if r.firstWrong >= 0 {
			detail("tenants %s to %s aren't routed as the last good table says", tenant(r.firstWrong), tenant(r.lastWrong))
		}
	} else {
		pass("a table with one bad route is rejected (%s), and the last good table keeps serving", strings.TrimPrefix(line, "tenants: "))
	}

	// Put a good table back, whatever happened above.
	restore := next()
	if err := p.send(table(restore, "even", -1)); err != nil || !p.waitApplied(restore, 15*time.Second) {
		fail("a good table after the bad one is applied")
		detail("no \"tenants: generation %d applied\" line within 15 s", restore)
		return 1
	}

	// 3. An old table arrives late: a control plane that lost leadership, or a
	// retry from before the last change. The admin socket calls it "stale".
	old := uint64(2)
	from := p.mark()
	mentions := func(l string) bool {
		return strings.HasPrefix(l, "tenants: ") && regexp.MustCompile(fmt.Sprintf(`\bgeneration %d\b`, old)).MatchString(l)
	}
	if err := p.send(table(old, "odd", -1)); err != nil {
		fail("a table older than the one serving is refused")
		detail("sending it: %v", err)
	} else if line, ok := p.waitLogFrom(from, mentions, 15*time.Second); !ok {
		fail("a table older than the one serving is refused")
		detail("no \"tenants: ...\" line mentioning generation %d within 15 s of sending it, with generation %d serving", old, restore)
	} else if r := probe(p.addr, "even"); r.err != nil || r.right != r.asked {
		fail("a table older than the one serving is refused")
		detail("generation %d serving, then generation %d arrived; the proxy logged %q", restore, old, line)
		detail("then: %v", r)
	} else {
		pass("a table older than the one serving is refused (%s)", strings.TrimPrefix(line, "tenants: "))
	}

	// 4. Latency with and without reloads.
	const rate = 200
	stop := make(chan struct{})
	time.AfterFunc(3*time.Second, func() { close(stop) })
	quiet := latencies(p.addr, rate, stop)
	stop = make(chan struct{})
	reloads := make(chan uint64, 1)
	go func() {
		var last uint64
		layouts := []string{"odd", "even"}
		for k := 0; ; k++ {
			select {
			case <-stop:
				reloads <- last
				return
			default:
			}
			last = next()
			if err := p.send(table(last, layouts[k%2], -1)); err != nil {
				reloads <- last
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
	}()
	time.AfterFunc(3*time.Second, func() { close(stop) })
	busy := latencies(p.addr, rate, stop)
	last := <-reloads
	before, during := p99(quiet), p99(busy)
	if during > before+25*time.Millisecond {
		fail("requests don't wait while a table is applied")
		detail("p99 %s with no reloads; %s while a %d-tenant table arrived every 100 ms (%d requests each, at %d a second)", ms(before), ms(during), tenantCount, len(quiet), rate)
	} else {
		pass("requests don't wait while a table is applied: p99 %s with no reloads, %s with a %d-tenant table every 100 ms", ms(before), ms(during), tenantCount)
	}
	if !p.waitApplied(last, 30*time.Second) {
		fail("the last table sent during the latency check is applied")
		detail("no \"tenants: generation %d applied\" line within 30 s", last)
		return 1
	}

	// 5. Memory while the control plane flaps: several control plane
	// instances reconnect at once and each replays its backlog, then the one
	// that wins sends the final table.
	const conns, each = 8, 12
	base := p.rss()
	peak := base
	sampling := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			if kib := p.rss(); kib > peak {
				peak = kib
			}
			select {
			case <-sampling:
				return
			case <-time.After(10 * time.Millisecond):
			}
		}
	}()
	first := gen + 1
	gen += conns * each
	began := time.Now()
	sendErrs := make(chan error, conns)
	var senders sync.WaitGroup
	for c := range conns {
		senders.Add(1)
		go func() {
			defer senders.Done()
			stream, err := net.Dial("unix", p.sock)
			if err != nil {
				sendErrs <- err
				return
			}
			defer stream.Close()
			for k := range each {
				// The instances' generations interleave, and alternate between two layouts.
				g := first + uint64(k*conns+c)
				_ = stream.SetWriteDeadline(time.Now().Add(30 * time.Second))
				if _, err := stream.Write(table(g, []string{"odd", "even"}[g%2], -1)); err != nil {
					sendErrs <- err
					return
				}
			}
		}()
	}
	senders.Wait()
	sent := time.Since(began)
	var sendErr error
	select {
	case sendErr = <-sendErrs:
	default:
	}
	final := next()
	if sendErr == nil {
		sendErr = p.send(table(final, "odd", -1))
	}
	applied := sendErr == nil && p.waitApplied(final, 60*time.Second)
	close(sampling)
	wg.Wait()
	grew := (peak - base) / 1024
	size := float64(len(table(final, "odd", -1))) / (1 << 20)
	switch {
	case sendErr != nil:
		fail("memory stays bounded while the control plane flaps")
		detail("sending the tables: %v", sendErr)
	case grew > 64:
		fail("memory stays bounded while the control plane flaps")
		detail("%d connections sent %d tables of about %.1f MiB each in %.1f s: resident memory went from %d MiB to %d MiB", conns, each, size, sent.Seconds(), base/1024, peak/1024)
	default:
		pass("memory stays bounded while the control plane flaps: %d connections sent %d tables of about %.1f MiB each in %.1f s; resident memory %d MiB at most, %d MiB before", conns, each, size, sent.Seconds(), peak/1024, base/1024)
	}
	if !applied {
		fail("after the control plane settles, its last table is the one serving")
		detail("no \"tenants: generation %d applied\" line within 60 s of the last table", final)
	} else if r := probe(p.addr, "odd"); r.err != nil || r.right != r.asked {
		fail("after the control plane settles, its last table is the one serving")
		detail("%v", r)
	} else {
		pass("after the control plane settles, its last table is the one serving")
	}

	if err := p.cmd.Process.Signal(syscall.Signal(0)); err != nil {
		fail("the proxy is still running")
		detail("%v", err)
	}
	if failed {
		return 1
	}
	return 0
}
