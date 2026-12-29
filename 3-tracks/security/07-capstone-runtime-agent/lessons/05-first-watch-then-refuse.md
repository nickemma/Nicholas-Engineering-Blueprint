# 05 First watch, then refuse

## The problem

Your agent refuses reliably. That makes it dangerous. In lesson 01, you took one program out of a list, and nobody got a report any more. On one machine, that's a nuisance. Your desk would give the same mistake to 300 machines within a second.

In July 2024, a security product did just that. A faulty file with new rules went to all customers at once, and about 8.5 million Windows machines didn't start any more. The rules came from the right people. They were only wrong.

## The mental model

- **A signature says who. It doesn't say "right".** Against mistakes of the right people, you need something else.
- **Ask the machine what it does,** instead of the people who built it. In `watch`, everything's allowed, and you get a list of all that would've been refused.
- **What you've watched is what has happened,** and no more. What only happens at the end of the month isn't on the list. And what an attacker has done meanwhile *is*.
- **One machine first.** If a new policy breaks something, then on one machine, and the desk stops by itself.
- **Silence can mean two things.** "Nothing was refused" is a good sign only if something was asked.

## The pattern

Watch. Write. Try it on one machine, until enough time has passed *and* enough has happened. If something new is refused there, stop, and tell a person.

## Build it

### Step 1. How much was asked?

The kernel's half counts the questions, whatever the answer is. And each line of a report says which version has decided, so that a refusal by the old policy isn't blamed on the new one.

<!-- edit: kernel/src/main.rs -->
~~~rust
static LOST: PerCpuArray<u64> = PerCpuArray::with_max_entries(1, 0);
~~~
~~~rust
static LOST: PerCpuArray<u64> = PerCpuArray::with_max_entries(1, 0);
#[map]
static ASKED: PerCpuArray<u64> = PerCpuArray::with_max_entries(1, 0);
~~~

<!-- edit: kernel/src/main.rs -->
~~~rust
        return None;
~~~
~~~rust
        return None;
    }
    if let Some(asked) = ASKED.get_ptr_mut(0) {
        unsafe { *asked += 1 }
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
const MAPS: [&str; 5] = ["SERVICES", "RULES", "PLACES", "EVENTS", "LOST"];
~~~
~~~rust
const MAPS: [&str; 6] = ["SERVICES", "RULES", "PLACES", "EVENTS", "LOST", "ASKED"];
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
    lost: PerCpuArray<MapData, u64>,
~~~
~~~rust
    lost: PerCpuArray<MapData, u64>,
    asked: PerCpuArray<MapData, u64>,
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
            lost: map("LOST")?.try_into()?,
~~~
~~~rust
            lost: map("LOST")?.try_into()?,
            asked: map("ASKED")?.try_into()?,
~~~

<!-- edit: agent/src/kernel.rs -->
~~~rust
    }
}
~~~
~~~rust
    }

    /// How often a service has asked for something since the machine has started, whatever the answer was.
    pub fn asked(&self) -> Result<u64> {
        Ok(self.asked.get(&0, 0)?.iter().sum())
    }
}
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
pub struct Line {
~~~
~~~rust
pub struct Line {
    pub version: u32, // the one that has decided
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
    pub version: u32,
    pub lost: u64,    // by the kernel's half, since the machine has started
~~~
~~~rust
    pub version: u32,
    pub asked: u64,   // all questions, whatever the answer was
    pub lost: u64,    // by the kernel's half, since the machine has started
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
        let (wish, refused) = (wish(event), event.refused == 1);
        if let Some(line) = self.lines.iter_mut().find(|l| l.wish == wish && l.service == service && l.refused == refused) {
~~~
~~~rust
        let (wish, refused, version) = (wish(event), event.refused == 1, event.rule.service >> 8);
        if let Some(line) =
            self.lines.iter_mut().find(|l| l.wish == wish && l.service == service && l.refused == refused && l.version == version)
        {
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
            self.lines.push(Line { service, wish, refused, by, uid: event.uid, count: 1, time: event.time, age: 0.0 });
~~~
~~~rust
            self.lines.push(Line { version, service, wish, refused, by, uid: event.uid, count: 1, time: event.time, age: 0.0 });
~~~

<!-- edit: agent/src/main.rs -->
~~~rust
    now: Option<Policy>,
~~~
~~~rust
    now: Option<Policy>,
    before: Option<Policy>, // only for its names
~~~

<!-- edit: agent/src/main.rs -->
~~~rust
        self.now = Some(policy);
~~~
~~~rust
        self.before = self.now.replace(policy);
~~~

<!-- edit: agent/src/main.rs -->
~~~rust
    /// The name of a service. An event can be from the moment before the last change, and then we don't guess.
~~~
~~~rust
    /// The name of a service. An event can be from the moment before the last change.
~~~

<!-- edit: agent/src/main.rs -->
~~~rust
        let policy = self.now.as_ref().filter(|policy| policy.version == number >> 8);
~~~
~~~rust
        let policy = [&self.now, &self.before].into_iter().flatten().find(|policy| policy.version == number >> 8);
~~~

<!-- edit: agent/src/main.rs -->
~~~rust
    let mut agent = Agent { key, state: state.into(), kernel: Kernel::load("/lab/kernel.o")?, now: None };
~~~
~~~rust
    let mut agent = Agent { key, state: state.into(), kernel: Kernel::load("/lab/kernel.o")?, now: None, before: None };
~~~

<!-- edit: agent/src/main.rs -->
~~~rust
        report.lost = agent.kernel.lost()?;
~~~
~~~rust
        report.lost = agent.kernel.lost()?;
        report.asked = agent.kernel.asked()?;
~~~

### Step 2. A trial

<!-- file: desk/rollout.go -->
~~~go
package main

import (
	"fmt"
	"maps"
	"slices"
	"time"
)

type stage string

const (
	everywhere stage = "everywhere"
	trial      stage = "on trial"
	stopped    stage = "STOPPED"
)

// Rollout is how far the newest policy has got. It survives a restart of the desk.
type Rollout struct {
	Newest Signed `json:"newest"`
	Before Signed `json:"before"` // the last one that was everywhere. All others keep it during a trial
	Stage  stage  `json:"stage"`
	First  string `json:"first"` // the machine that tries it out
	Why    string `json:"why"`

	version, before int
	since           time.Time // when the first machine told us that it has it
	asked           int       // and how many questions its services had asked by then
}

// Trial says when we've seen enough. A machine on which nothing happens proves nothing, so time alone isn't enough.
type Trial struct {
	time      time.Duration
	questions int
}

// begin chooses the first machine: the first name of those that talk to us. Without any, there's nobody to protect.
func (f *Fleet) begin(signed Signed, version int, now time.Time) Rollout {
	next := Rollout{Newest: signed, version: version, Before: f.Before, before: f.before, Stage: trial}
	if f.Stage == everywhere {
		next.Before, next.before = f.Newest, f.version
	}
	for _, name := range slices.Sorted(maps.Keys(f.machines)) {
		if now.Sub(f.machines[name].seen) <= silent {
			next.First = name
			return next
		}
	}
	next.Stage = everywhere
	return next
}

// want says which policy a machine should have now.
func (f *Fleet) want(machine string) (Signed, int) {
	if f.Stage == everywhere || machine == f.First {
		return f.Newest, f.version
	}
	return f.Before, f.before
}

// watch looks at what the first machine says during a trial. It has to be called before the report's lines are added to the sums.
func (f *Fleet) watch(r Report, now time.Time) error {
	if f.Stage != trial || r.Machine != f.First || r.Version != f.version {
		return nil
	}
	if f.since.IsZero() || r.Asked < f.asked { // it has just got it, or the machine has started again
		f.since, f.asked = now, r.Asked
	}
	for _, line := range r.Lines {
		// What was refused before is nothing new: somebody is still knocking at the same door.
		if line.Refused && line.Version == f.version && f.wishes[wish{line.Service, line.Wish, true}] == nil {
			f.Stage, f.Why = stopped, fmt.Sprintf("%s %s", line.Service, line.Wish)
			return f.save()
		}
	}
	if now.Sub(f.since) >= f.trial.time && r.Asked-f.asked >= f.trial.questions {
		f.Stage = everywhere
		return f.save()
	}
	return nil
}

// Go is for a person who has looked at it, and wants it everywhere now.
func (f *Fleet) Go() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.Stage, f.Why = everywhere, ""
	return f.save()
}
~~~

<!-- edit: desk/fleet.go -->
~~~go
type Line struct {
~~~
~~~go
type Line struct {
	Version int     `json:"version"` // of the policy that has decided
~~~

<!-- edit: desk/fleet.go -->
~~~go
	Version int    `json:"version"`
~~~
~~~go
	Version int    `json:"version"`
	Asked   int    `json:"asked"` // by the services, since the machine has started
~~~

<!-- edit: desk/fleet.go -->
~~~go
	mu       sync.Mutex
	dir      string
	key      ed25519.PublicKey
	newest   Signed
	version  int
~~~
~~~go
	mu    sync.Mutex
	dir   string
	key   ed25519.PublicKey
	trial Trial
	Rollout
~~~

<!-- edit: desk/fleet.go -->
~~~go
func newFleet(dir string, key ed25519.PublicKey) (*Fleet, error) {
	f := &Fleet{dir: dir, key: key, machines: map[string]*machine{}, wishes: map[wish]*sum{}}
	text, err := os.ReadFile(filepath.Join(dir, "newest"))
~~~
~~~go
func newFleet(dir string, key ed25519.PublicKey, trial Trial) (*Fleet, error) {
	f := &Fleet{dir: dir, key: key, trial: trial, machines: map[string]*machine{}, wishes: map[wish]*sum{}}
	f.Stage = everywhere
	text, err := os.ReadFile(filepath.Join(dir, "rollout"))
~~~

<!-- edit: desk/fleet.go -->
~~~go
	if err := json.Unmarshal(text, &f.newest); err != nil {
		return nil, err
	}
	f.version, err = f.newest.open(key)
	return f, err
}

// Publish takes a new policy. The desk checks it only to be polite: the agents don't believe the desk.
func (f *Fleet) Publish(signed Signed) (int, error) {
~~~
~~~go
	if err := json.Unmarshal(text, &f.Rollout); err != nil {
		return nil, err
	}
	if f.version, err = f.Newest.open(key); err != nil {
		return nil, err
	}
	if f.Before.Policy != "" {
		f.before, err = f.Before.open(key)
	}
	return f, err
}

func (f *Fleet) save() error {
	text, err := json.Marshal(f.Rollout)
	if err != nil {
		return err
	}
	return keep(filepath.Join(f.dir, "rollout"), text)
}

// Publish takes a new policy. The desk checks it only to be polite: the agents don't believe the desk.
func (f *Fleet) Publish(signed Signed, now time.Time) (int, error) {
~~~

<!-- edit: desk/fleet.go -->
~~~go
	text, err := json.Marshal(signed)
	if err != nil {
		return 0, err
	}
	if err := keep(filepath.Join(f.dir, "newest"), text); err != nil {
		return 0, err
	}
	f.newest, f.version = signed, version
~~~
~~~go
	old := f.Rollout
	f.Rollout = f.begin(signed, version, now)
	if err := f.save(); err != nil {
		f.Rollout = old
		return 0, err
	}
~~~

<!-- edit: desk/fleet.go -->
~~~go
	f.add(r)
	m.Report, m.seen = r, now
	m.Lines = nil // they're in the sums
	if want := f.want(r.Machine); want > r.Version {
		return f.newest, nil
	}
	return Signed{}, nil
}

func (f *Fleet) want(string) int { return f.version }
~~~
~~~go
	if err := f.watch(r, now); err != nil {
		return Signed{}, err
	}
	f.add(r)
	m.Report, m.seen = r, now
	m.Lines = nil // they're in the sums
	if policy, version := f.want(r.Machine); version > r.Version {
		return policy, nil
	}
	return Signed{}, nil
}
~~~

<!-- edit: desk/fleet.go -->
~~~go
	fmt.Fprintf(w, "newest: version %d\n", f.version)
~~~
~~~go
	fmt.Fprintf(w, "newest: version %d, %s", f.version, f.Stage)
	if f.Stage != everywhere {
		fmt.Fprintf(w, " on %s", f.First)
	}
	if f.Why != "" {
		fmt.Fprintf(w, ", because: %s", f.Why)
	}
	fmt.Fprintln(w)
~~~

Some of these decisions can be argued about. So argue:

- **What was refused before doesn't stop a trial.** Otherwise, anybody who knocks at the shop's door once a minute could make sure that no new policy ever arrives.
- **Something *new* does stop it,** also if it was an attacker. They can do that once, on one machine, and then a person sees exactly what they've tried. With `go`, the person can say: "that's what it's for. Go on."
- **There's no way back.** Versions only go forwards, that was the point of lesson 03. If version 3 is bad, somebody signs a version 4 that says what 2 has said. The other machines have never left 2.
- **The desk may forget the clock, and never the stop.** After a restart, a trial begins again. But a stopped policy stays stopped.

<!-- edit: desk/main.go -->
~~~go
//	desk serve DIR PUBLIC AGENTS OPERATORS   listens on two addresses: one for the machines, one for people
~~~
~~~go
//	desk serve DIR PUBLIC AGENTS PEOPLE TRIAL   listens on two addresses. A new policy is on trial for this time, "1h" for example
//	desk pretend AGENTS COUNT                plays machines that believe everything
~~~

<!-- edit: desk/main.go -->
~~~go
			version, err = f.Publish(signed)
~~~
~~~go
			version, err = f.Publish(signed, time.Now())
~~~

<!-- edit: desk/main.go -->
~~~go
	})
	mux.HandleFunc("GET /machines", func(w http.ResponseWriter, _ *http.Request) { f.Machines(w, time.Now()) })
~~~
~~~go
	})
	mux.HandleFunc("POST /go", func(w http.ResponseWriter, _ *http.Request) {
		if err := f.Go(); err != nil {
			http.Error(w, err.Error(), http.StatusInternalServerError)
			return
		}
		fmt.Fprintln(w, "it goes everywhere now")
	})
	mux.HandleFunc("GET /machines", func(w http.ResponseWriter, _ *http.Request) { f.Machines(w, time.Now()) })
~~~

<!-- edit: desk/main.go -->
~~~go
func serve(dir, public, agents, people string) error {
~~~
~~~go
func serve(dir, public, agents, people, long string) error {
~~~

<!-- edit: desk/main.go -->
~~~go
	fleet, err := newFleet(dir, key)
~~~
~~~go
	trial, err := time.ParseDuration(long)
	if err != nil {
		return err
	}
	fleet, err := newFleet(dir, key, Trial{trial, 100})
~~~

<!-- edit: desk/main.go -->
~~~go
	err := errors.New("desk key NAME | sign SECRET POLICY | serve DIR PUBLIC AGENTS OPERATORS")
~~~
~~~go
	err := errors.New("desk key NAME | sign SECRET POLICY | serve DIR PUBLIC AGENTS PEOPLE TRIAL | pretend AGENTS COUNT")
~~~

<!-- edit: desk/main.go -->
~~~go
	case len(args) == 5 && args[0] == "serve":
		err = serve(args[1], args[2], args[3], args[4])
~~~
~~~go
	case len(args) == 6 && args[0] == "serve":
		err = serve(args[1], args[2], args[3], args[4], args[5])
	case len(args) == 3 && args[0] == "pretend":
		err = pretend("http://"+args[1]+"/sync", args[2])
~~~

Your real machine needs some company:

<!-- file: desk/pretend.go -->
~~~go
package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
	"time"
)

// pretend plays machines that have no kernel to protect. They take each policy that they get, and nothing ever happens on them.
func pretend(url, count string) error {
	n, err := strconv.Atoi(count)
	if err != nil {
		return err
	}
	failed := make(chan error)
	client := &http.Client{Timeout: 5 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: n}}
	for i := range n {
		go func() {
			me := Report{Machine: fmt.Sprintf("pretend-%d", i+1)}
			for range time.Tick(200 * time.Millisecond) {
				body, _ := json.Marshal(me)
				answer, err := client.Post(url, "application/json", bytes.NewReader(body))
				if err != nil {
					failed <- err
					return
				}
				var signed Signed
				err = json.NewDecoder(answer.Body).Decode(&signed)
				answer.Body.Close()
				if err == nil && signed.Policy != "" {
					_ = json.Unmarshal([]byte(signed.Policy), &me)
				}
			}
		}()
	}
	return <-failed
}
~~~

<!-- edit: desk/fleet_test.go -->
~~~go
	f, err := newFleet(t.TempDir(), key)
~~~
~~~go
	f, err := newFleet(t.TempDir(), key, Trial{time.Minute, 100})
~~~

<!-- edit: desk/fleet_test.go -->
~~~go
	if _, err := f.Publish(signed); err != nil {
~~~
~~~go
	if _, err := f.Publish(signed, start); err != nil {
~~~

<!-- edit: desk/fleet_test.go -->
~~~go
		if _, err := f.Publish(bad); err == nil {
~~~
~~~go
		if _, err := f.Publish(bad, start); err == nil {
~~~

<!-- edit: desk/fleet_test.go -->
~~~go
		if _, err := f.Publish(sign(old)); err == nil {
~~~
~~~go
		if _, err := f.Publish(sign(old), start); err == nil {
~~~

<!-- edit: desk/fleet_test.go -->
~~~go
	again, err := newFleet(f.dir, key)
~~~
~~~go
	again, err := newFleet(f.dir, key, f.trial)
~~~

<!-- file: desk/rollout_test.go -->
~~~go
package main

import (
	"testing"
	"time"
)

// three machines that have version 1, and then version 2 comes.
func onTrial(t *testing.T) (*Fleet, func(int) Signed) {
	t.Helper()
	key, sign := person(t)
	f := fleet(t, key)
	publish(t, f, sign(1))
	for _, name := range []string{"b", "a", "c"} {
		says(t, f, Report{Machine: name, Version: 1, Asked: 1000}, start)
	}
	publish(t, f, sign(2))
	return f, sign
}

func refused(version int, what string) []Line {
	return []Line{{Version: version, Service: "shop", Wish: what, Refused: true, Count: 1}}
}

func TestOneMachineGoesFirst(t *testing.T) {
	f, _ := onTrial(t)
	if got := says(t, f, Report{Machine: "a", Version: 1}, start); got != 2 {
		t.Errorf("a should try 2, and got %d", got)
	}
	for name, has := range map[string]int{"b": 1, "new": 0} {
		if got := says(t, f, Report{Machine: name, Version: has}, start); got != 1-has {
			t.Errorf("%s should stay with 1, and got %d", name, got)
		}
	}
}

func TestATrialNeedsTimeAndQuestions(t *testing.T) {
	for _, c := range []struct {
		what  string
		after time.Duration
		asked int
		want  stage
	}{
		{"enough of both", time.Minute, 1100, everywhere},
		{"too early", 59 * time.Second, 5000, trial},
		{"nothing has happened there", time.Hour, 1099, trial},
	} {
		f, _ := onTrial(t)
		says(t, f, Report{Machine: "a", Version: 2, Asked: 1000}, start)
		says(t, f, Report{Machine: "a", Version: 2, Asked: c.asked}, start.Add(c.after))
		if f.Stage != c.want {
			t.Errorf("%s: %s", c.what, f.Stage)
		}
	}
}

func TestARestartedMachineCountsFromTheBeginning(t *testing.T) {
	f, _ := onTrial(t)
	says(t, f, Report{Machine: "a", Version: 2, Asked: 1000}, start)
	says(t, f, Report{Machine: "a", Version: 2, Asked: 5}, start.Add(50*time.Second))
	says(t, f, Report{Machine: "a", Version: 2, Asked: 200}, start.Add(70*time.Second))
	if f.Stage != trial {
		t.Error("20 seconds after its start, it was enough")
	}
}

func TestSomethingNewIsRefusedAndItStops(t *testing.T) {
	f, sign := onTrial(t)
	says(t, f, Report{Machine: "a", Version: 2, Lines: refused(2, "starts /bin/sort")}, start)
	says(t, f, Report{Machine: "a", Version: 2, Asked: 9000}, start.Add(time.Hour))
	if f.Stage != stopped || f.Why != "shop starts /bin/sort" {
		t.Errorf("%s: %s", f.Stage, f.Why)
	}
	if got := says(t, f, Report{Machine: "b"}, start); got != 1 {
		t.Errorf("b got %d", got)
	}
	again, err := newFleet(f.dir, f.key, f.trial)
	if err != nil || again.Stage != stopped {
		t.Errorf("after a restart of the desk: %s, %v", again.Stage, err)
	}
	publish(t, f, sign(3))
	if got := says(t, f, Report{Machine: "b"}, start); f.Stage != trial || got != 1 {
		t.Errorf("version 3: %s, and b got %d instead of the last good one", f.Stage, got)
	}
}

func TestWhatDoesntStopATrial(t *testing.T) {
	for what, r := range map[string]Report{
		"another machine":         {Machine: "b", Version: 1, Lines: refused(1, "starts /bin/x")},
		"decided by the old one":  {Machine: "a", Version: 2, Lines: refused(1, "starts /bin/x")},
		"it was refused before":   {Machine: "a", Version: 2, Lines: refused(2, "starts /bin/id")},
		"it was only noticed now": {Machine: "a", Version: 2, Lines: []Line{{Version: 2, Service: "shop", Wish: "starts /bin/x", Count: 1}}},
	} {
		f, _ := onTrial(t)
		says(t, f, Report{Machine: "c", Version: 1, Lines: refused(1, "starts /bin/id")}, start)
		says(t, f, r, start)
		if f.Stage != trial {
			t.Errorf("%s: %s because %s", what, f.Stage, f.Why)
		}
	}
}

func TestAPersonCanSayGo(t *testing.T) {
	f, _ := onTrial(t)
	says(t, f, Report{Machine: "a", Version: 2, Lines: refused(2, "starts /bin/sort")}, start)
	if err := f.Go(); err != nil {
		t.Fatal(err)
	}
	if got := says(t, f, Report{Machine: "b", Version: 1}, start); got != 2 {
		t.Errorf("b got %d", got)
	}
}
~~~

<!-- run: set -o pipefail && cargo fmt --all && cargo clippy -q --all-targets -- -D warnings && gofmt -l desk && (cd desk && go vet ./... && go test ./...) | sed 's/\t[0-9.]*s$//;s/(cached)//' -->

~~~bash
cargo fmt --all && cargo clippy -q --all-targets -- -D warnings
gofmt -l desk
(cd desk && go vet ./... && go test ./...) | sed 's/\t[0-9.]*s$//;s/(cached)//'
~~~

~~~text
$ cargo fmt --all && cargo clippy -q --all-targets -- -D warnings
$ gofmt -l desk
$ (cd desk && go vet ./... && go test ./...) | sed 's/\t[0-9.]*s$//;s/(cached)//'
ok  	desk
~~~

### Step 3. A month

Three policies. The first one allows nothing, and only watches:

<!-- file: policies/watch.json -->
~~~json
{
  "version": 1,
  "services": [
    {
      "name": "shop",
      "mode": "watch",
      "starts": [],
      "connects": [],
      "listens": [],
      "writes": []
    }
  ]
}
~~~

The second one is what you'd write after a day of watching. The third one comes from somebody who tidies up:

<!-- file: policies/refuse.json -->
~~~json
{
  "version": 2,
  "services": [
    {
      "name": "shop",
      "mode": "refuse",
      "starts": ["/srv/shop", "/bin/sh", "/bin/cat", "/bin/wc", "/bin/gzip"],
      "connects": ["127.0.0.1:5433"],
      "listens": ["127.0.0.1:8080"],
      "writes": ["/srv/backup/"]
    }
  ]
}
~~~

<!-- file: policies/tidy.json -->
~~~json
{
  "version": 3,
  "services": [
    {
      "name": "shop",
      "mode": "refuse",
      "starts": ["/srv/shop", "/bin/sh", "/bin/cat", "/bin/wc", "/bin/sort", "/bin/uniq"],
      "connects": ["127.0.0.1:5433"],
      "listens": ["127.0.0.1:8080"],
      "writes": ["/srv/backup/"]
    }
  ]
}
~~~

<!-- edit: guest/town.sh -->
~~~bash
    mkdir -p /srv/orders /etc/cron
    i=100; while [ $i -lt 140 ]; do echo "one lamp" > /srv/orders/2026-12-28-$i; i=$((i + 1)); done
    printf '127.0.0.1:5433\nnot-a-real-password\n' > /srv/settings
    cp shop /srv/ && chown -R shop /srv/orders /srv/settings && chmod 600 /srv/settings && chmod 1777 /tmp
~~~
~~~bash
    mkdir -p /srv/orders /srv/backup /etc/cron
    i=100; while [ $i -lt 140 ]; do echo "one lamp" > /srv/orders/2026-12-28-$i; i=$((i + 1)); done
    printf '127.0.0.1:5433\nnot-a-real-password\n' > /srv/settings
    cp shop /srv/ && chown -R shop /srv/orders /srv/backup /srv/settings && chmod 600 /srv/settings && chmod 1777 /tmp
~~~

<!-- edit: guest/town.sh -->
~~~bash
ask() { wget -q -O - "http://127.0.0.1:8080$1"; }
open_desk() {
    mkdir -p desk-state
    desk serve desk-state ada.public 127.0.0.1:9000 127.0.0.1:9001 >> out/desk.txt 2>&1 & desk=$!
~~~
~~~bash
day() { # visitors, a report, and a backup in the night
    for i in $(seq 10); do ask "/order?id=2026-12-28-1$i" > /dev/null; done
    ask '/report?day=2026-12-28' > /dev/null
    in_shop /bin/sh -c 'cat /srv/orders/2026-* | gzip > /srv/backup/orders.gz'
}
end_of_month() { in_shop /bin/sh -c 'sort /srv/orders/2026-* | uniq -c > /srv/backup/month'; }
ask() { wget -q -O - "http://127.0.0.1:8080$1"; }
open_desk() {
    mkdir -p desk-state
    desk serve desk-state ada.public 127.0.0.1:9000 127.0.0.1:9001 2s >> out/desk.txt 2>&1 & desk=$!
~~~

<!-- file: guest/month.sh -->
~~~bash
# A month with the desk: first we only watch, then we refuse, and then somebody tidies up.
. ./town.sh
town
open_desk
start_agent machine-1
desk pretend 127.0.0.1:9000 2 > /dev/null 2>&1 &
sleep 0.5
people policy watch.json
people go /dev/null
sleep 0.5
open_shop
echo "== we watch for a day"
day; ask '/report?day=x;id;' > /dev/null
sleep 0.5
people wishes
echo "== now we refuse"
people policy refuse.json
sleep 0.5; people machines
day; day; sleep 2; day; sleep 0.5
people machines
echo "== the end of the month"
end_of_month; sleep 0.5
people wishes | grep refused
echo "== somebody tidies up"
people policy tidy.json
sleep 0.5; day; sleep 0.5
people machines
~~~

<!-- run: for name in watch refuse tidy; do bin/desk sign keys/ada.secret policies/$name.json > signed/$name.json; done && ./build.sh && ./vm.sh guest/month.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json -->

~~~bash
for name in watch refuse tidy; do bin/desk sign keys/ada.secret policies/$name.json > signed/$name.json; done
./build.sh
./vm.sh guest/month.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
~~~

~~~text
$ for name in watch refuse tidy; do bin/desk sign keys/ada.secret policies/$name.json > signed/$name.json; done
$ ./build.sh
$ ./vm.sh guest/month.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
version 1 is the newest
it goes everywhere now
== we watch for a day
    13  noticed  shop  connects 127.0.0.1:5433  on 1
     8  refused  (unknown)  starts /srv/shop  on 1
     3  noticed  shop  starts /bin/cat  on 1
     3  noticed  shop  starts /bin/sh  on 1
     2  noticed  shop  starts /bin/wc  on 1
     1  noticed  shop  listens 127.0.0.1:8080  on 1
     1  noticed  shop  starts /bin/gzip  on 1
     1  noticed  shop  starts /bin/id  on 1
     1  noticed  shop  starts /srv/shop  on 1
     1  noticed  shop  writes /srv/backup/orders.gz  on 1
== now we refuse
version 2 is the newest
newest: version 2, on trial on machine-1
machine-1  version 2  lost 0  here
pretend-1  version 1  lost 0  here
pretend-2  version 1  lost 0  here
newest: version 2, everywhere
machine-1  version 2  lost 0  here
pretend-1  version 2  lost 0  here
pretend-2  version 2  lost 0  here
== the end of the month
/bin/sh: 1: /bin/sh: 1: sort: Operation not permitted
uniq: Operation not permitted
     8  refused  (unknown)  starts /srv/shop  on 1
     1  refused  shop  starts /bin/sort  on 1
     1  refused  shop  starts /bin/uniq  on 1
== somebody tidies up
version 3 is the newest
/bin/sh: 1: gzip: Operation not permitted
newest: version 3, STOPPED on machine-1, because: shop starts /bin/gzip
machine-1  version 3  lost 0  here
pretend-1  version 2  lost 0  here
pretend-2  version 2  lost 0  here
~~~

Take your time for this one. It has three stories in it.

**The day of watching.** The list is short, and you could've written most of it yourself. But would you have thought of `gzip`? And there's one line that doesn't belong there. While we were watching, somebody was in the shop, and they've started `id`. Whoever copies the list into a policy allows it to them forever. **A list from watching is a draft. Somebody has to read it who knows the shop.**

**The end of the month.** Version 2 has passed its trial. It was everywhere, and all was well, until the monthly report came along with `sort` and `uniq`. This is a false alarm of the expensive kind: something honest was refused. No trial of one day could have found it. Now you know why such tools are often left in `watch` for weeks, and then again and again only for *some* of the rules.

**The tidying.** Version 3 has `sort` and `uniq`, and somebody has thrown out `gzip`, because "nobody needs that". The desk stopped it after one refused backup on one machine. The other two still have version 2.

## Break it

What does a trial need? Take away the second condition, and let time alone be enough. In `rollout.go`, that's `&& r.Asked-f.asked >= f.trial.questions`. Which test fails? Now imagine the real thing: a new policy is published on Friday evening, and the first machine is one that nobody visits on weekends. On Monday morning, it goes everywhere, with a perfect score.

Then put it back.

## Check it

1. Why is the first machine the one with the first name in the alphabet, and not a random one? Whom would you choose in real life?
2. The shop and the bank are in the same policy. The bank's part changes, and the trial runs on a machine that has only a shop. What does it prove?
3. Somebody has taken over the first machine, and wants the bad new policy to go everywhere. Can they do that?
4. In `watch`, an attack isn't refused. When is that all right?

<details><summary>Answers</summary>

1. So that you know where to look, and so that a test can rely on it. In real life, choose one that has real visitors, all the services, and somebody nearby who notices quickly. And change it from time to time, or else it becomes a special machine.
2. Nothing. The questions that count come from another service. A better desk would want a number for *each* service in the policy that has changed. That's one of the exercises.
3. Yes. They only have to keep silent about refusals, and invent some questions. A trial protects you from mistakes, not from an attacker on the first machine. The policy still needs a person's signature, so what goes everywhere is at least one that somebody has wanted.
4. When you have something else that notices, such as your rules from Part 04, and for a time that somebody has written down. "We'll switch it on later" without a date means never.

</details>

**Explain it:** To the boss, in three sentences: why the thing that's supposed to protect us only watches for the next three weeks.

Commit your work.

**Read.** CrowdStrike's [root cause analysis](https://www.crowdstrike.com/wp-content/uploads/2024/08/Channel-File-291-Incident-Root-Cause-Analysis-08.06.2024.pdf) of the incident of July 2024. Make a list of what they changed afterwards, and mark what your desk has already.
