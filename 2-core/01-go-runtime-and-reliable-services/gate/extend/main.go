// Command extend checks the "Extend what you built" features of core 01 by
// running the learner's own control plane and workers. It contains no
// solution: it only sends requests, starts and kills processes, and compares
// what comes back with exercises.md. gate/extend.sh builds and runs it.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"time"
)

var (
	failed bool
	logs   string
	client = &http.Client{Timeout: 5 * time.Second}
)

func pass(name string) { fmt.Println("PASS  " + name) }

func fail(name, detail string) {
	failed = true
	fmt.Println("FAIL  " + name)
	for _, line := range strings.Split(strings.TrimRight(detail, "\n"), "\n") {
		fmt.Println("      " + line)
	}
}

func check(ok bool, name, detail string) bool {
	if ok {
		pass(name)
	} else {
		fail(name, detail)
	}
	return ok
}

// process is one running binary whose output goes to a log file.
type process struct {
	cmd  *exec.Cmd
	log  string
	done chan struct{}
}

func start(bin, name string, env ...string) *process {
	path := filepath.Join(logs, name+".log")
	f, err := os.Create(path)
	if err != nil {
		panic(err)
	}
	cmd := exec.Command(bin)
	cmd.Env = append(os.Environ(), env...)
	cmd.Stdout, cmd.Stderr = f, f
	if err := cmd.Start(); err != nil {
		panic(err)
	}
	p := &process{cmd: cmd, log: path, done: make(chan struct{})}
	go func() { cmd.Wait(); f.Close(); close(p.done) }()
	return p
}

func (p *process) kill() {
	p.cmd.Process.Kill()
	<-p.done
}

func (p *process) output() string {
	b, _ := os.ReadFile(p.log)
	return string(b)
}

type job struct {
	ID            int64  `json:"id"`
	State         string `json:"state"`
	FailureReason string `json:"failure_reason"`
	Attempts      *int   `json:"attempts"`
}

func request(method, url, body string) (int, []byte, error) {
	req, err := http.NewRequest(method, url, strings.NewReader(body))
	if err != nil {
		return 0, nil, err
	}
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	return resp.StatusCode, b, err
}

func create(base string, durationMS int) (job, error) {
	code, body, err := request("POST", base+"/jobs", fmt.Sprintf(`{"description":"extension check","duration_ms":%d}`, durationMS))
	if err != nil {
		return job{}, err
	}
	if code != http.StatusCreated {
		return job{}, fmt.Errorf("POST /jobs: status %d: %s", code, body)
	}
	var j job
	return j, json.Unmarshal(body, &j)
}

func get(base string, id int64) (job, []byte, error) {
	code, body, err := request("GET", fmt.Sprintf("%s/jobs/%d", base, id), "")
	if err != nil {
		return job{}, nil, err
	}
	if code != http.StatusOK {
		return job{}, body, fmt.Errorf("GET /jobs/%d: status %d: %s", id, code, body)
	}
	var j job
	return j, body, json.Unmarshal(body, &j)
}

func waitHealthy(base string, p *process) bool {
	for i := 0; i < 100; i++ {
		select {
		case <-p.done:
			return false
		default:
		}
		if code, _, err := request("GET", base+"/health", ""); err == nil && code == 200 {
			return true
		}
		time.Sleep(100 * time.Millisecond)
	}
	return false
}

// waitFor polls a job until cond holds or the time is up, and returns the last state seen.
func waitFor(base string, id int64, within time.Duration, cond func(job) bool) (job, bool) {
	deadline := time.Now().Add(within)
	var last job
	for time.Now().Before(deadline) {
		j, _, err := get(base, id)
		if err == nil {
			last = j
			if cond(j) {
				return j, true
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	return last, false
}

func attempts(j job) int {
	if j.Attempts == nil {
		return -1
	}
	return *j.Attempts
}

func describe(j job) string {
	return fmt.Sprintf("state %q, attempts %d (-1: no attempts field), failure_reason %q", j.State, attempts(j), j.FailureReason)
}

// ---------------------------------------------------------------- Extension 1: list

type page struct {
	Jobs []json.RawMessage `json:"jobs"`
	Next *int64            `json:"next"`
}

func list(base, query string) (page, []byte, int, error) {
	code, body, err := request("GET", base+"/jobs"+query, "")
	if err != nil {
		return page{}, nil, 0, err
	}
	var p page
	if code == http.StatusOK {
		err = json.Unmarshal(body, &p)
	}
	return p, body, code, err
}

func ids(p page) []int64 {
	out := []int64{}
	for _, raw := range p.Jobs {
		var j job
		json.Unmarshal(raw, &j)
		out = append(out, j.ID)
	}
	return out
}

func checkList(sw, base string) {
	p := start(sw, "list-control-plane", "LISTEN_ADDR="+strings.TrimPrefix(base, "http://"), "GRPC_ADDR=127.0.0.1:19190", "LEASE_TTL=1s")
	defer p.kill()
	if !waitHealthy(base, p) {
		fail("the control plane starts", p.output())
		return
	}
	for i := 0; i < 5; i++ {
		if _, err := create(base, 0); err != nil {
			fail("POST /jobs", err.Error())
			return
		}
	}
	for _, id := range []int64{2, 4} {
		if code, body, err := request("POST", fmt.Sprintf("%s/jobs/%d/cancel", base, id), ""); err != nil || code != 200 {
			fail("cancel a job", fmt.Sprintf("status %d %s %v", code, body, err))
			return
		}
	}

	want := func(name, query string, wantIDs []int64, wantNext *int64) {
		pg, body, code, err := list(base, query)
		ok := err == nil && code == 200 && slices.Equal(ids(pg), wantIDs) && reflect.DeepEqual(pg.Next, wantNext)
		next := "null"
		if wantNext != nil {
			next = fmt.Sprint(*wantNext)
		}
		check(ok, name, fmt.Sprintf("GET /jobs%s: want 200, IDs %v and next %s\ngot status %d: %s %v", query, wantIDs, next, code, body, err))
	}
	three := int64(3)
	want("GET /jobs lists every job in ID order, next null", "", []int64{1, 2, 3, 4, 5}, nil)
	want("?state=cancelled lists only cancelled jobs", "?state=cancelled", []int64{2, 4}, nil)
	want("?state=queued&limit=2: the first page, and next to continue from", "?state=queued&limit=2", []int64{1, 3}, &three)
	want("?state=queued&limit=2&after=3: the last page, next null", "?state=queued&limit=2&after=3", []int64{5}, nil)

	_, body, code, _ := list(base, "?state=failed")
	check(code == 200 && bytes.Contains(body, []byte(`"jobs":[]`)), "a state with no jobs gives \"jobs\":[], not null",
		fmt.Sprintf("status %d: %s", code, body))

	pg, _, _, _ := list(base, "")
	same := len(pg.Jobs) == 5
	for _, raw := range pg.Jobs {
		var j job
		json.Unmarshal(raw, &j)
		_, one, err := get(base, j.ID)
		var a, b any
		json.Unmarshal(raw, &a)
		json.Unmarshal(one, &b)
		if err != nil || !reflect.DeepEqual(a, b) {
			same = false
		}
	}
	check(same, "each listed job is exactly what GET /jobs/{id} returns", "a listed job differs from GET /jobs/{id}")

	for i := 0; i < 25; i++ {
		create(base, 0)
	}
	twenty := int64(20)
	want("with no limit, a page holds 20 jobs", "", seq(1, 20), &twenty)
	want("?limit=100 holds up to 100", "?limit=100", seq(1, 30), nil)

	ok := true
	var bad []string
	for _, q := range []string{"?state=done", "?state=Queued", "?limit=0", "?limit=101", "?limit=x", "?after=-1", "?after=x"} {
		code, body, err := request("GET", base+"/jobs"+q, "")
		var e struct {
			Error string `json:"error"`
		}
		json.Unmarshal(body, &e)
		if err != nil || code != 400 || e.Error == "" {
			ok = false
			bad = append(bad, fmt.Sprintf("GET /jobs%s: status %d: %s", q, code, body))
		}
	}
	check(ok, "a bad state, limit or after gets 400 with an error message", strings.Join(bad, "\n"))
}

func seq(from, to int64) []int64 {
	var out []int64
	for i := from; i <= to; i++ {
		out = append(out, i)
	}
	return out
}

// ---------------------------------------------------------------- Extension 2: attempts

func checkAttempts(sw, worker, base string) {
	addr := strings.TrimPrefix(base, "http://")
	grpc := "127.0.0.1:19191"
	env := []string{"LISTEN_ADDR=" + addr, "GRPC_ADDR=" + grpc, "LEASE_TTL=1s", "SHUTDOWN_GRACE=2s"}

	var bad []string
	for _, v := range []string{"0", "101", "three"} {
		p := start(sw, "max-attempts-"+v, append(env, "MAX_ATTEMPTS="+v)...)
		select {
		case <-p.done:
			if p.cmd.ProcessState.ExitCode() == 0 || !strings.Contains(p.output(), "MAX_ATTEMPTS") {
				bad = append(bad, fmt.Sprintf("MAX_ATTEMPTS=%s: exit %d, output %q", v, p.cmd.ProcessState.ExitCode(), p.output()))
			}
		case <-time.After(3 * time.Second):
			bad = append(bad, fmt.Sprintf("MAX_ATTEMPTS=%s: still running after 3 s", v))
			p.kill()
		}
	}
	check(len(bad) == 0, "MAX_ATTEMPTS of 0, 101 or not a number stops the control plane at start-up, naming the setting", strings.Join(bad, "\n"))

	cp := start(sw, "attempts-control-plane", append(env, "MAX_ATTEMPTS=2")...)
	defer cp.kill()
	if !waitHealthy(base, cp) {
		fail("the control plane starts with MAX_ATTEMPTS=2", cp.output())
		return
	}
	a, err := create(base, 5000)
	if err != nil {
		fail("POST /jobs", err.Error())
		return
	}
	check(attempts(a) == 0, "a new job reports \"attempts\": 0", describe(a))

	workerEnv := func(name string) []string {
		return []string{"CONTROL_PLANE=" + grpc, "WORKER_NAME=" + name, "SHUTDOWN_GRACE=2s"}
	}
	for n := 1; n <= 2; n++ {
		w := start(worker, fmt.Sprintf("worker-%d", n), workerEnv(fmt.Sprintf("w%d", n))...)
		j, ok := waitFor(base, a.ID, 10*time.Second, func(j job) bool { return j.State == "running" && attempts(j) == n })
		if !check(ok, fmt.Sprintf("attempt %d: a worker starts the job, and attempts is %d", n, n), "last seen: "+describe(j)) {
			w.kill()
			return
		}
		w.kill() // SIGKILL in the middle of the 5-second job
		if n == 1 {
			j, ok = waitFor(base, a.ID, 6*time.Second, func(j job) bool { return j.State == "queued" })
			if !check(ok && attempts(j) == 1, "after the first worker dies, the lease expires and the job is queued again, attempts still 1", "last seen: "+describe(j)) {
				return
			}
		}
	}
	j, ok := waitFor(base, a.ID, 6*time.Second, func(j job) bool { return j.State != "running" })
	check(ok && j.State == "failed" && j.FailureReason == "gave up after 2 attempts" && attempts(j) == 2,
		"after the second, it fails with \"gave up after 2 attempts\" instead of going back to the queue", "last seen: "+describe(j))
	code, body, _ := request("GET", fmt.Sprintf("%s/effects/%d", base, a.ID), "")
	check(code == 200 && bytes.Contains(body, []byte(`"effects":0`)), "the given-up job has no effect", fmt.Sprintf("GET /effects/%d: %d %s", a.ID, code, body))

	b, err := create(base, 0)
	if err != nil {
		fail("POST /jobs", err.Error())
		return
	}
	w := start(worker, "worker-3", workerEnv("w3")...)
	defer w.kill()
	j, ok = waitFor(base, b.ID, 10*time.Second, func(j job) bool { return j.State == "completed" })
	check(ok && attempts(j) == 1, "a job that runs once completes with attempts 1", "last seen: "+describe(j))
	time.Sleep(1500 * time.Millisecond)
	again, _, _ := get(base, a.ID)
	check(again.State == "failed", "the failed job is never handed out again", "last seen: "+describe(again))
}

func main() {
	sw := flag.String("switchyard", "", "the control plane binary")
	worker := flag.String("worker", "", "the worker binary")
	only := flag.String("only", "all", "all, list or attempts")
	flag.StringVar(&logs, "logs", os.TempDir(), "folder for process output")
	flag.Parse()

	if *only == "all" || *only == "list" {
		fmt.Println("== Extension 1: list jobs")
		checkList(*sw, "http://127.0.0.1:18180")
	}
	if *only == "all" || *only == "attempts" {
		fmt.Println("== Extension 2: give up on a job that keeps losing its worker")
		checkAttempts(*sw, *worker, "http://127.0.0.1:18181")
	}

	matches, _ := filepath.Glob(filepath.Join(logs, "*.log"))
	var races []string
	for _, m := range matches {
		b, _ := os.ReadFile(m)
		if bytes.Contains(b, []byte("WARNING: DATA RACE")) {
			races = append(races, filepath.Base(m))
		}
	}
	check(len(races) == 0, "the race detector reported nothing", "data races in: "+strings.Join(races, ", "))
	if failed {
		os.Exit(1)
	}
}
