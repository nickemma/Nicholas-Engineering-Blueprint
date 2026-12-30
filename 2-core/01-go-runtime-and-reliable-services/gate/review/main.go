// Command review is the core 01 review lab's driver. It runs a notification
// receiver that Switchyard posts to, then works through three phases:
// the receiver answers, the receiver hangs, the receiver recovers. It reads
// Switchyard's /metrics throughout and prints one line per check. It exits
// 1 if any check fails.
package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

var failed bool

func pass(format string, args ...any) { fmt.Printf("PASS  "+format+"\n", args...) }
func fail(format string, args ...any) {
	failed = true
	fmt.Printf("FAIL  "+format+"\n", args...)
}
func detail(format string, args ...any) { fmt.Printf("      "+format+"\n", args...) }

// ---------------------------------------------------------------- the receiver

type hung struct {
	opened time.Time
	closed time.Time // zero while Switchyard still holds the request open
}

type receiver struct {
	mu      sync.Mutex
	hanging bool
	release chan struct{} // closed to let hung requests finish
	got     map[int64]int // job ID → notifications received while answering
	hung    []*hung
}

func (r *receiver) ServeHTTP(w http.ResponseWriter, req *http.Request) {
	body, _ := io.ReadAll(req.Body)
	r.mu.Lock()
	if r.hanging {
		h := &hung{opened: time.Now()}
		r.hung = append(r.hung, h)
		release := r.release
		r.mu.Unlock()
		// Never answer. Note when Switchyard gives up and closes the
		// request, or answer 503 once the gate lets go.
		select {
		case <-req.Context().Done():
			r.mu.Lock()
			h.closed = time.Now()
			r.mu.Unlock()
		case <-release:
			w.WriteHeader(http.StatusServiceUnavailable)
		}
		return
	}
	var ev struct {
		JobID int64 `json:"job_id"`
	}
	if err := json.Unmarshal(body, &ev); err == nil {
		r.got[ev.JobID]++
	}
	r.mu.Unlock()
}

func (r *receiver) setHanging(on bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.hanging = on
}

func (r *receiver) count(id int64) int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.got[id]
}

// ---------------------------------------------------------------- talking to Switchyard

var client = &http.Client{Timeout: 10 * time.Second}

var keySeq atomic.Int64

func create(base string) (int64, error) {
	n := keySeq.Add(1) // read once: other clients count on it at the same time
	body := fmt.Sprintf(`{"description":"review lab %d","duration_ms":%d}`, n, n%3)
	key := fmt.Sprintf("review-%d-%d", os.Getpid(), n)
	for attempt := 0; attempt < 50; attempt++ {
		req, _ := http.NewRequest(http.MethodPost, base+"/jobs", bytes.NewBufferString(body))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Idempotency-Key", key)
		resp, err := client.Do(req)
		if err != nil {
			return 0, err
		}
		data, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		switch resp.StatusCode {
		case http.StatusCreated:
			var j struct {
				ID int64 `json:"id"`
			}
			return j.ID, json.Unmarshal(data, &j)
		case http.StatusServiceUnavailable, http.StatusConflict:
			time.Sleep(20 * time.Millisecond)
		default:
			return 0, fmt.Errorf("POST /jobs: %d %s", resp.StatusCode, data)
		}
	}
	return 0, fmt.Errorf("POST /jobs: still busy after 50 tries")
}

func state(base string, id int64) string {
	resp, err := client.Get(base + "/jobs/" + strconv.FormatInt(id, 10))
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	var j struct {
		State string `json:"state"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&j)
	return j.State
}

// metrics returns every unlabelled sample on /metrics.
func metrics(base string) map[string]float64 {
	resp, err := client.Get(base + "/metrics")
	if err != nil {
		return nil
	}
	defer resp.Body.Close()
	out := map[string]float64{}
	sc := bufio.NewScanner(resp.Body)
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) != 2 || strings.HasPrefix(f[0], "#") || strings.Contains(f[0], "{") {
			continue
		}
		if v, err := strconv.ParseFloat(f[1], 64); err == nil {
			out[f[0]] = v
		}
	}
	return out
}

// createMany creates n jobs from 8 clients, spread over spread, and
// returns their IDs.
func createMany(base string, n int, spread time.Duration) ([]int64, error) {
	ids := make([]int64, n)
	errs := make(chan error, n)
	var next atomic.Int64
	var wg sync.WaitGroup
	gap := spread / time.Duration(n)
	start := time.Now()
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				i := int(next.Add(1)) - 1
				if i >= n {
					return
				}
				time.Sleep(time.Until(start.Add(time.Duration(i) * gap)))
				id, err := create(base)
				if err != nil {
					errs <- err
					return
				}
				ids[i] = id
			}
		}()
	}
	wg.Wait()
	close(errs)
	return ids, <-errs
}

// waitCompleted waits up to limit for every job to be completed, and
// returns how many were.
func waitCompleted(base string, ids []int64, limit time.Duration) int {
	deadline := time.Now().Add(limit)
	left := slices.Clone(ids)
	for {
		var still []int64
		for _, id := range left {
			if state(base, id) != "completed" {
				still = append(still, id)
			}
		}
		left = still
		if len(left) == 0 || time.Now().After(deadline) {
			return len(ids) - len(left)
		}
		time.Sleep(100 * time.Millisecond)
	}
}

// ---------------------------------------------------------------- the phases

func main() {
	base := flag.String("url", "http://127.0.0.1:18280", "Switchyard's HTTP address")
	listen := flag.String("listen", "127.0.0.1:18290", "where the receiver listens (Switchyard's NOTIFY_URL)")
	timeout := flag.Duration("timeout", 500*time.Millisecond, "Switchyard's NOTIFY_TIMEOUT")
	capacity := flag.Int("capacity", 50, "Switchyard's NOTIFY_QUEUE_CAPACITY")
	flag.Parse()

	rcv := &receiver{got: map[int64]int{}, release: make(chan struct{})}
	ln, err := net.Listen("tcp", *listen)
	if err != nil {
		fmt.Println("the receiver couldn't listen:", err)
		os.Exit(1)
	}
	go func() { _ = http.Serve(ln, rcv) }()

	// 1. The receiver answers: every finished job is notified once.
	ids, err := createMany(*base, 100, time.Second)
	if err != nil {
		fmt.Println("couldn't create jobs:", err)
		os.Exit(1)
	}
	waitCompleted(*base, ids, 15*time.Second)
	deadline := time.Now().Add(5 * time.Second)
	missing := 0
	for {
		missing = 0
		for _, id := range ids {
			if rcv.count(id) == 0 {
				missing++
			}
		}
		if missing == 0 || time.Now().After(deadline) {
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	dupes := 0
	for _, id := range ids {
		if rcv.count(id) > 1 {
			dupes++
		}
	}
	if missing == 0 && dupes == 0 {
		pass("a receiver that answers was told about every finished job once (100 of 100)")
	} else {
		fail("a receiver that answers is told about every finished job once")
		detail("%d of 100 jobs were never notified, %d were notified more than once", missing, dupes)
	}
	before := metrics(*base)
	baseline, ok := before["go_goroutines"]
	if !ok {
		fmt.Println("GET /metrics has no go_goroutines; the module's gate needs it too")
		os.Exit(1)
	}
	if _, ok := before["notify_queue_depth"]; !ok {
		fail("GET /metrics reports notify_queue_depth")
	}

	// 2. The receiver hangs: it accepts each request and never answers.
	rcv.setHanging(true)
	fmt.Println("the receiver now hangs; sending 1,000 jobs over 5 s")
	maxDepth := 0.0
	sampling := make(chan struct{})
	sampled := make(chan struct{})
	go func() {
		defer close(sampled)
		for {
			if d, ok := metrics(*base)["notify_queue_depth"]; ok && d > maxDepth {
				maxDepth = d
			}
			select {
			case <-sampling:
				return
			case <-time.After(100 * time.Millisecond):
			}
		}
	}()
	began := time.Now()
	hangIDs, err := createMany(*base, 1000, 5*time.Second)
	if err != nil {
		fail("Switchyard accepts jobs while the receiver hangs")
		detail("%v", err)
		hangIDs = slices.DeleteFunc(hangIDs, func(id int64) bool { return id == 0 })
	}
	done := waitCompleted(*base, hangIDs, 10*time.Second)
	took := time.Since(began)
	if done == len(hangIDs) && done == 1000 {
		pass("jobs kept finishing while the receiver hung (1000 of 1000 in %.1f s)", took.Seconds())
	} else {
		fail("jobs keep finishing while the receiver hangs")
		detail("%d of 1000 jobs completed in %.1f s. A notification must never hold up a job.", done, took.Seconds())
	}
	time.Sleep(time.Until(began.Add(7 * time.Second)))
	close(sampling)
	<-sampled
	if maxDepth <= float64(*capacity) {
		pass("the notification queue stayed within NOTIFY_QUEUE_CAPACITY (largest depth %.0f of %d)", maxDepth, *capacity)
	} else {
		fail("the notification queue stays within NOTIFY_QUEUE_CAPACITY")
		detail("notify_queue_depth reached %.0f with NOTIFY_QUEUE_CAPACITY=%d. Memory grows with every job while the receiver is down.", maxDepth, *capacity)
	}

	// 3. The receiver recovers. Give Switchyard one timeout and a second to
	// let go of the requests it sent while the receiver hung.
	rcv.setHanging(false)
	limit := *timeout + time.Second
	time.Sleep(limit)
	rcv.mu.Lock()
	open, slow := 0, 0
	var longest time.Duration
	for _, h := range rcv.hung {
		end := h.closed
		if end.IsZero() {
			open++
			end = time.Now()
		}
		held := end.Sub(h.opened)
		if held > limit {
			slow++
		}
		longest = max(longest, held)
	}
	sentWhileHung := len(rcv.hung)
	close(rcv.release) // answer whatever is still open
	rcv.mu.Unlock()
	switch {
	case sentWhileHung == 0:
		fail("Switchyard gives up on a receiver that never answers")
		detail("no notification reached the receiver while it hung")
	case slow == 0:
		pass("each of the %d requests to a hung receiver was given up within NOTIFY_TIMEOUT (longest %d ms)", sentWhileHung, longest.Milliseconds())
	default:
		fail("each request to a hung receiver is given up within NOTIFY_TIMEOUT (%v)", *timeout)
		detail("%d of %d requests were held longer than %v, %d still open; the longest for %.1f s", slow, sentWhileHung, limit, open, longest.Seconds())
	}

	// Everything finished is accounted for: sent, failed, dropped, or still
	// queued. Nothing disappears without a count.
	total := float64(len(ids) + len(hangIDs))
	var m map[string]float64
	deadline = time.Now().Add(15 * time.Second)
	for {
		m = metrics(*base)
		if m["notify_queue_depth"] == 0 && m["notify_sent_total"]+m["notify_failed_total"]+m["notify_dropped_total"] >= total {
			break
		}
		if time.Now().After(deadline) {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	accounted := m["notify_sent_total"] + m["notify_failed_total"] + m["notify_dropped_total"] + m["notify_queue_depth"]
	if accounted == total && m["notify_queue_depth"] == 0 {
		pass("every finished job was sent, failed or dropped, and counted (%.0f = %.0f sent + %.0f failed + %.0f dropped)",
			total, m["notify_sent_total"], m["notify_failed_total"], m["notify_dropped_total"])
	} else {
		fail("every finished job is sent, failed or dropped, and counted")
		detail("%.0f jobs finished; sent %.0f, failed %.0f, dropped %.0f, still queued %.0f",
			total, m["notify_sent_total"], m["notify_failed_total"], m["notify_dropped_total"], m["notify_queue_depth"])
	}

	// A job that finishes now is notified promptly: the sender isn't stuck.
	began = time.Now()
	id, err := create(*base)
	if err == nil {
		for rcv.count(id) == 0 && time.Since(began) < 5*time.Second {
			time.Sleep(20 * time.Millisecond)
		}
	}
	if err == nil && rcv.count(id) == 1 {
		pass("after recovery, a new job was run and notified in %d ms", time.Since(began).Milliseconds())
	} else {
		fail("after recovery, a new job's notification arrives within 5 s")
	}

	// No goroutine outlives its work.
	var now float64
	for range 50 {
		now = metrics(*base)["go_goroutines"]
		if now <= baseline+3 {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	if now <= baseline+3 {
		pass("goroutines came back to the baseline (%.0f before the hang, %.0f after)", baseline, now)
	} else {
		fail("goroutines come back to the baseline")
		detail("%.0f before the receiver hung; %.0f ten seconds after it recovered. Something starts goroutines that never end.", baseline, now)
	}

	if failed {
		os.Exit(1)
	}
}
