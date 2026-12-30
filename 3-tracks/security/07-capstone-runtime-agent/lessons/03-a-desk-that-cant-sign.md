# 03 A desk that can't sign

## The problem

One machine is easy. You copy the policy there and start the agent. With 300 machines, you need something that gives out the policies, and knows who has which one. And as soon as you build it, you've built the best target in the house: whoever takes it over writes the rules for all of them.

## The mental model

- **The agent calls, always.** Then a machine needs no open port, and nobody can call an agent and talk it into something.
- **The desk is a postman.** It carries a letter from a person to a machine. A postman can lose a letter, or bring it late. He shouldn't be able to *write* one.
- **So the letter needs a signature,** and the key for it is not on the desk. It's with a person, or in a device that asks a person.
- **A signature is forever.** The policy from last year was signed, too, and it was looser. So an old letter is as dangerous as a wrong one. Versions only go forwards.

## The pattern

Trust the content, and not who brings it. You've seen it in Part 05 with releases: the store may be anywhere, because the signature travels along.

## Build it

### Step 1. The letter

<!-- file: desk/go.mod -->
~~~text
module desk

go 1.27
~~~

<!-- file: desk/seal.go -->
~~~go
package main

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
)

// Signed is a policy as it travels: the text that a person has written, and their signature.
type Signed struct {
	Policy    string `json:"policy,omitempty"`
	Signature string `json:"signature,omitempty"`
}

// With these words before the text, a signature for something else is worth nothing here.
const context = "agent policy v1\n"

func seal(key ed25519.PrivateKey, policy string) Signed {
	return Signed{policy, hex.EncodeToString(ed25519.Sign(key, []byte(context+policy)))}
}

// open gives back the version, if somebody with the key has signed exactly this.
func (s Signed) open(key ed25519.PublicKey) (int, error) {
	signature, err := hex.DecodeString(s.Signature)
	if err != nil || !ed25519.Verify(key, []byte(context+s.Policy), signature) {
		return 0, errors.New("the signature is wrong")
	}
	var policy struct{ Version int }
	if err := json.Unmarshal([]byte(s.Policy), &policy); err != nil {
		return 0, fmt.Errorf("signed, but not a policy: %w", err)
	}
	if policy.Version < 1 {
		return 0, errors.New("a policy needs a version, and the first one is 1")
	}
	return policy.Version, nil
}
~~~

What's signed is the *text*, byte for byte, and not "the policy". If you signed an object and built the text again on the other side, then two languages would have to agree on each space. They don't.

### Step 2. The desk

<!-- file: desk/fleet.go -->
~~~go
package main

import (
	"cmp"
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sync"
	"time"
)

// Line is something that a service wanted and its policy doesn't have.
type Line struct {
	Service string  `json:"service"`
	Wish    string  `json:"wish"`
	Refused bool    `json:"refused"`
	By      string  `json:"by"`
	UID     int     `json:"uid"`
	Count   int     `json:"count"`
	Age     float64 `json:"age"` // of the first one, in milliseconds, when the agent sent it
}

// Report is what an agent tells us five times a second.
type Report struct {
	Machine string `json:"machine"`
	Version int    `json:"version"`
	Lost    int    `json:"lost"`
	Dropped int    `json:"dropped"`
	Lines   []Line `json:"lines"`
}

type machine struct {
	Report
	seen time.Time
}

type wish struct {
	service, wish string
	refused       bool
}

type sum struct {
	count    int
	machines map[string]bool
}

// Anybody who reaches our port can send us names. So there's an end to what we keep.
const (
	mostMachines = 1000
	mostWishes   = 10000
	silent       = 2 * time.Second
)

var goodName = regexp.MustCompile(`^[a-z0-9-]{1,40}$`)

// Fleet is all that the desk knows: the newest policy, and what the machines have said.
type Fleet struct {
	mu       sync.Mutex
	dir      string
	key      ed25519.PublicKey
	newest   Signed
	version  int
	machines map[string]*machine
	wishes   map[wish]*sum
}

func newFleet(dir string, key ed25519.PublicKey) (*Fleet, error) {
	f := &Fleet{dir: dir, key: key, machines: map[string]*machine{}, wishes: map[wish]*sum{}}
	text, err := os.ReadFile(filepath.Join(dir, "newest"))
	if errors.Is(err, os.ErrNotExist) {
		return f, nil
	} else if err != nil {
		return nil, err
	}
	if err := json.Unmarshal(text, &f.newest); err != nil {
		return nil, err
	}
	f.version, err = f.newest.open(key)
	return f, err
}

// Publish takes a new policy. The desk checks it only to be polite: the agents don't believe the desk.
func (f *Fleet) Publish(signed Signed) (int, error) {
	version, err := signed.open(f.key)
	if err != nil {
		return 0, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if version <= f.version {
		return 0, fmt.Errorf("version %d isn't newer than %d", version, f.version)
	}
	text, err := json.Marshal(signed)
	if err != nil {
		return 0, err
	}
	if err := keep(filepath.Join(f.dir, "newest"), text); err != nil {
		return 0, err
	}
	f.newest, f.version = signed, version
	return version, nil
}

// keep writes the whole file or none of it.
func keep(path string, text []byte) error {
	file, err := os.Create(path + ".new")
	if err != nil {
		return err
	}
	_, err = file.Write(text)
	if err := errors.Join(err, file.Sync(), file.Close()); err != nil {
		return err
	}
	return os.Rename(path+".new", path)
}

// Sync writes down what a machine says, and answers with the policy that it should have. If it has that already, the answer is empty.
func (f *Fleet) Sync(r Report, now time.Time) (Signed, error) {
	if !goodName.MatchString(r.Machine) {
		return Signed{}, errors.New("a strange name for a machine")
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	m := f.machines[r.Machine]
	if m == nil {
		if len(f.machines) == mostMachines {
			return Signed{}, errors.New("too many machines")
		}
		m = &machine{}
		f.machines[r.Machine] = m
	}
	f.add(r)
	m.Report, m.seen = r, now
	m.Lines = nil // they're in the sums
	if want := f.want(r.Machine); want > r.Version {
		return f.newest, nil
	}
	return Signed{}, nil
}

func (f *Fleet) want(string) int { return f.version }

func (f *Fleet) add(r Report) {
	for _, line := range r.Lines {
		key := wish{line.Service, line.Wish, line.Refused}
		s := f.wishes[key]
		if s == nil {
			if len(f.wishes) == mostWishes {
				continue
			}
			s = &sum{machines: map[string]bool{}}
			f.wishes[key] = s
		}
		s.count += line.Count
		s.machines[r.Machine] = true
	}
}

// Machines shows who's there. A machine that says nothing is the one to look at first.
func (f *Fleet) Machines(w io.Writer, now time.Time) {
	f.mu.Lock()
	defer f.mu.Unlock()
	fmt.Fprintf(w, "newest: version %d\n", f.version)
	for _, name := range slices.Sorted(maps.Keys(f.machines)) {
		m := f.machines[name]
		state := "here"
		if away := now.Sub(m.seen); away > silent {
			state = fmt.Sprintf("SILENT for %.0f s", away.Seconds())
		}
		fmt.Fprintf(w, "%-10s version %d  lost %d  %s\n", name, m.Version, m.Lost+m.Dropped, state)
	}
}

// Wishes shows what the services wanted, the most frequent first.
func (f *Fleet) Wishes(w io.Writer) {
	f.mu.Lock()
	defer f.mu.Unlock()
	keys := slices.SortedFunc(maps.Keys(f.wishes), func(a, b wish) int {
		return cmp.Or(f.wishes[b].count-f.wishes[a].count, cmp.Compare(a.service+a.wish, b.service+b.wish))
	})
	for _, k := range keys {
		verdict := "noticed"
		if k.refused {
			verdict = "refused"
		}
		fmt.Fprintf(w, "%6d  %s  %s  %s  on %d\n", f.wishes[k].count, verdict, k.service, k.wish, len(f.wishes[k].machines))
	}
}
~~~

<!-- file: desk/main.go -->
~~~go
// desk: gives the agents their policy, and shows what the services wanted. It can't write a policy itself.
//
//	desk key NAME                            makes NAME.secret and NAME.public. The secret half stays with a person
//	desk sign SECRET POLICY                  prints the policy with a signature
//	desk serve DIR PUBLIC AGENTS OPERATORS   listens on two addresses: one for the machines, one for people
package main

import (
	"crypto/ed25519"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"os"
	"strings"
	"time"
)

func readKey(path string, size int) ([]byte, error) {
	text, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	key, err := hex.DecodeString(strings.TrimSpace(string(text)))
	if err != nil || len(key) != size {
		return nil, fmt.Errorf("%s isn't a key", path)
	}
	return key, nil
}

func makeKey(name string) error {
	public, secret, err := ed25519.GenerateKey(nil)
	if err != nil {
		return err
	}
	return errors.Join(
		os.WriteFile(name+".secret", []byte(hex.EncodeToString(secret.Seed())+"\n"), 0o600),
		os.WriteFile(name+".public", []byte(hex.EncodeToString(public)+"\n"), 0o644))
}

func sign(secret, file string) error {
	seed, err := readKey(secret, ed25519.SeedSize)
	if err != nil {
		return err
	}
	policy, err := os.ReadFile(file)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(seal(ed25519.NewKeyFromSeed(seed), string(policy)))
}

// hears reads one JSON value of at most a megabyte.
func hears[T any](w http.ResponseWriter, r *http.Request) (T, error) {
	var value T
	err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 1<<20)).Decode(&value)
	return value, err
}

func (f *Fleet) forAgents() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /sync", func(w http.ResponseWriter, r *http.Request) {
		report, err := hears[Report](w, r)
		var answer Signed
		if err == nil {
			answer, err = f.Sync(report, time.Now())
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		for _, line := range report.Lines {
			if line.Refused {
				log.Printf("%s: %s %s, %d times, by %q as user %d, %.0f ms ago", report.Machine, line.Service, line.Wish, line.Count, line.By, line.UID, line.Age)
			}
		}
		_ = json.NewEncoder(w).Encode(answer) // if the agent has hung up, it'll ask again
	})
	return mux
}

func (f *Fleet) forPeople() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /policy", func(w http.ResponseWriter, r *http.Request) {
		signed, err := hears[Signed](w, r)
		version := 0
		if err == nil {
			version, err = f.Publish(signed)
		}
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		fmt.Fprintf(w, "version %d is the newest\n", version)
	})
	mux.HandleFunc("GET /machines", func(w http.ResponseWriter, _ *http.Request) { f.Machines(w, time.Now()) })
	mux.HandleFunc("GET /wishes", func(w http.ResponseWriter, _ *http.Request) { f.Wishes(w) })
	return mux
}

func serve(dir, public, agents, people string) error {
	key, err := readKey(public, ed25519.PublicKeySize)
	if err != nil {
		return err
	}
	fleet, err := newFleet(dir, key)
	if err != nil {
		return err
	}
	stopped := make(chan error)
	for address, handler := range map[string]http.Handler{agents: fleet.forAgents(), people: fleet.forPeople()} {
		server := &http.Server{Addr: address, Handler: handler, ReadTimeout: 5 * time.Second, WriteTimeout: 5 * time.Second, MaxHeaderBytes: 1 << 13}
		go func() { stopped <- server.ListenAndServe() }()
	}
	return <-stopped
}

func main() {
	log.SetFlags(0)
	err := errors.New("desk key NAME | sign SECRET POLICY | serve DIR PUBLIC AGENTS OPERATORS")
	switch args := os.Args[1:]; {
	case len(args) == 2 && args[0] == "key":
		err = makeKey(args[1])
	case len(args) == 3 && args[0] == "sign":
		err = sign(args[1], args[2])
	case len(args) == 5 && args[0] == "serve":
		err = serve(args[1], args[2], args[3], args[4])
	}
	if err != nil {
		log.Fatal("desk: ", err)
	}
}
~~~

Three decisions:

- **Two addresses.** The agents get one door, and people get another one. An agent that somebody has taken over can't publish anything, and it can't even see the page with the machines.
- **There's an end to everything that comes from outside.** A thousand machines, ten thousand different wishes, a megabyte for one report. The names have to look like names, because they end up on somebody's screen.
- **A silent machine is shown.** From here, a dead agent and a cut cable look the same. Both are worth a walk.

<!-- file: desk/fleet_test.go -->
~~~go
package main

import (
	"crypto/ed25519"
	"fmt"
	"strings"
	"testing"
	"time"
)

var start = time.Unix(1_767_000_000, 0)

func person(t *testing.T) (ed25519.PublicKey, func(version int) Signed) {
	t.Helper()
	public, secret, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	return public, func(version int) Signed { return seal(secret, fmt.Sprintf(`{"version":%d,"services":[]}`, version)) }
}

func fleet(t *testing.T, key ed25519.PublicKey) *Fleet {
	t.Helper()
	f, err := newFleet(t.TempDir(), key)
	if err != nil {
		t.Fatal(err)
	}
	return f
}

func publish(t *testing.T, f *Fleet, signed Signed) {
	t.Helper()
	if _, err := f.Publish(signed); err != nil {
		t.Fatal(err)
	}
}

// says sends a report, and gives back the version of the answer. 0 is "nothing new".
func says(t *testing.T, f *Fleet, r Report, now time.Time) int {
	t.Helper()
	answer, err := f.Sync(r, now)
	if err != nil {
		t.Fatal(err)
	}
	if answer.Policy == "" {
		return 0
	}
	version, err := answer.open(f.key)
	if err != nil {
		t.Fatal(err)
	}
	return version
}

func TestOnlyAPersonWritesAPolicy(t *testing.T) {
	key, sign := person(t)
	_, stranger := person(t)
	f := fleet(t, key)
	changed := sign(2)
	changed.Policy = strings.Replace(changed.Policy, "2", "3", 1)
	for name, bad := range map[string]Signed{"another key": stranger(2), "changed afterwards": changed, "no signature": {Policy: `{"version":2}`}, "version 0": sign(0)} {
		if _, err := f.Publish(bad); err == nil {
			t.Errorf("%s: the desk took it", name)
		}
	}
	publish(t, f, sign(2))
	for _, old := range []int{1, 2} {
		if _, err := f.Publish(sign(old)); err == nil {
			t.Errorf("version %d came after 2", old)
		}
	}
}

func TestAMachineGetsWhatItHasntGot(t *testing.T) {
	key, sign := person(t)
	f := fleet(t, key)
	if got := says(t, f, Report{Machine: "a"}, start); got != 0 {
		t.Errorf("there's no policy yet, and it got %d", got)
	}
	publish(t, f, sign(3))
	if got := says(t, f, Report{Machine: "a"}, start); got != 3 {
		t.Errorf("it got %d", got)
	}
	if got := says(t, f, Report{Machine: "a", Version: 3}, start); got != 0 {
		t.Errorf("it has 3 already, and got %d", got)
	}
}

func TestADeskThatStartsAgainKnowsItsPolicy(t *testing.T) {
	key, sign := person(t)
	f := fleet(t, key)
	publish(t, f, sign(3))
	again, err := newFleet(f.dir, key)
	if err != nil {
		t.Fatal(err)
	}
	if got := says(t, again, Report{Machine: "a"}, start); got != 3 {
		t.Errorf("it gives out %d", got)
	}
}

func TestSilenceIsShown(t *testing.T) {
	key, _ := person(t)
	f := fleet(t, key)
	says(t, f, Report{Machine: "a"}, start)
	says(t, f, Report{Machine: "b"}, start.Add(9*time.Second))
	var out strings.Builder
	f.Machines(&out, start.Add(10*time.Second))
	if strings.Count(out.String(), "SILENT") != 1 || !strings.Contains(out.String(), "SILENT for 10 s") {
		t.Error(out.String())
	}
}

func TestThereIsAnEndToWhatWeKeep(t *testing.T) {
	key, _ := person(t)
	f := fleet(t, key)
	for i := range mostWishes + 10 {
		says(t, f, Report{Machine: "a", Lines: []Line{{Service: "shop", Wish: fmt.Sprint("starts /", i), Count: 1}}}, start)
	}
	if len(f.wishes) != mostWishes {
		t.Errorf("%d wishes", len(f.wishes))
	}
	for i := range mostMachines + 10 {
		_, _ = f.Sync(Report{Machine: fmt.Sprint("m", i)}, start)
	}
	if len(f.machines) != mostMachines {
		t.Errorf("%d machines", len(f.machines))
	}
	if _, err := f.Sync(Report{Machine: "a\nb"}, start); err == nil {
		t.Error("a name with two lines")
	}
}
~~~

### Step 3. The agent learns to call

<!-- edit: agent/Cargo.toml -->
~~~toml
serde_json = "1"
~~~
~~~toml
serde_json = "1"
ed25519-dalek = "2"
~~~

<!-- file: agent/src/desk.rs -->
~~~rust
//! Talks to the desk. The agent always calls, and nobody can call the agent. And it doesn't believe the desk, only a person's signature.
use crate::policy::Policy;
use crate::report::Report;
use ed25519_dalek::{Signature, VerifyingKey};
use serde::{Deserialize, Serialize};
use std::error::Error;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::time::Duration;

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const PATIENCE: Duration = Duration::from_secs(1);
const LONGEST_ANSWER: u64 = 1 << 20;

/// A policy as it travels: the text that a person has written, and their signature.
#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
pub struct Signed {
    pub policy: String,
    pub signature: String,
}

pub fn hex<const N: usize>(text: &str) -> Result<[u8; N]> {
    let text = text.trim().as_bytes();
    if text.len() != 2 * N || !text.iter().all(u8::is_ascii_hexdigit) {
        return Err("not the hex number that we need".into());
    }
    let mut out = [0; N];
    for (byte, pair) in out.iter_mut().zip(text.chunks(2)) {
        *byte = u8::from_str_radix(std::str::from_utf8(pair)?, 16)?;
    }
    Ok(out)
}

impl Signed {
    /// Checks everything before anything changes: who has signed it, whether it's newer than what we have, and what's in it.
    pub fn open(&self, key: &VerifyingKey, have: u32) -> Result<Policy> {
        let signature = Signature::from_bytes(&hex(&self.signature)?);
        let what = [b"agent policy v1\n", self.policy.as_bytes()].concat();
        key.verify_strict(&what, &signature).map_err(|_| "the signature is wrong")?;
        let policy = Policy::read(self.policy.as_bytes())?;
        if policy.version <= have {
            return Err(format!("version {} isn't newer than ours, {have}", policy.version).into());
        }
        Ok(policy)
    }
}

/// Tells the desk what has happened, and gets a policy if there's a newer one.
pub fn sync(desk: &SocketAddr, report: &Report) -> Result<Option<Signed>> {
    let mut connection = TcpStream::connect_timeout(desk, PATIENCE)?;
    connection.set_read_timeout(Some(PATIENCE))?;
    connection.set_write_timeout(Some(PATIENCE))?;
    let body = serde_json::to_vec(report)?;
    write!(connection, "POST /sync HTTP/1.0\r\nContent-Length: {}\r\n\r\n", body.len())?;
    connection.write_all(&body)?;
    let mut answer = Vec::new();
    connection.take(LONGEST_ANSWER).read_to_end(&mut answer)?;
    let end = answer.windows(4).position(|w| w == b"\r\n\r\n").ok_or("half an answer")?;
    if !answer.starts_with(b"HTTP/1.0 200 ") {
        return Err(String::from_utf8_lossy(&answer[..end.min(40)]).into());
    }
    let signed: Signed = serde_json::from_slice(&answer[end + 4..])?;
    Ok((!signed.policy.is_empty()).then_some(signed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use ed25519_dalek::{Signer, SigningKey};

    fn sign(key: u8, words: &str, policy: &str) -> Signed {
        let signature = SigningKey::from_bytes(&[key; 32]).sign(format!("{words}{policy}").as_bytes());
        Signed { policy: policy.into(), signature: signature.to_bytes().iter().map(|b| format!("{b:02x}")).collect() }
    }

    #[test]
    fn only_what_a_person_has_signed_and_only_forwards() {
        let ours = SigningKey::from_bytes(&[1; 32]).verifying_key();
        let words = "agent policy v1\n";
        let two = r#"{"version":2,"services":[]}"#;
        let why = |signed: Signed, have| signed.open(&ours, have).err().map(|e| e.to_string()).unwrap_or_default();

        assert_eq!(why(sign(1, words, two), 1), "");
        assert_eq!(why(sign(9, words, two), 1), "the signature is wrong");
        assert_eq!(why(sign(1, "", two), 1), "the signature is wrong");
        assert_eq!(why(Signed { policy: two.replace('2', "3"), ..sign(1, words, two) }, 1), "the signature is wrong");
        assert_eq!(why(sign(1, words, two), 2), "version 2 isn't newer than ours, 2");
        assert_eq!(why(sign(1, words, two), 3), "version 2 isn't newer than ours, 3");
        assert_eq!(why(Signed::default(), 0), "not the hex number that we need");
    }

    /// The desk and the agent are written in two languages. This was signed by the desk's program.
    #[test]
    fn the_desk_signs_what_we_read() {
        let from_the_desk: Signed = serde_json::from_str(include_str!("../../signed/shop-1.json")).unwrap();
        let key = VerifyingKey::from_bytes(&hex(include_str!("../../keys/ada.public")).unwrap()).unwrap();
        assert_eq!(from_the_desk.open(&key, 0).unwrap().version, 1);
    }
}
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
//! What the services wanted, in words.
use crate::shared::{CONNECT, Event, LISTEN, POWER, START, WRITE};
use std::net::{Ipv4Addr, Ipv6Addr};

pub fn text(bytes: &[u8]) -> String {
~~~
~~~rust
//! What the desk hears from us. The same wish a thousand times is one line with a number.
use crate::shared::{CONNECT, Event, LISTEN, POWER, START, WRITE};
use serde::Serialize;
use std::net::{Ipv4Addr, Ipv6Addr};

const MOST: usize = 1000;

#[derive(Serialize)]
pub struct Line {
    pub service: String,
    pub wish: String,
    pub refused: bool,
    pub by: String,
    pub uid: u32,
    pub count: u64,
    #[serde(skip)]
    pub time: u64, // of the first one, in nanoseconds since the machine has started
    pub age: f64, // of the first one, in milliseconds, when we send it
}

#[derive(Serialize, Default)]
pub struct Report {
    pub machine: String,
    pub version: u32,
    pub lost: u64,    // by the kernel's half, since the machine has started
    pub dropped: u64, // by us, because the desk was away for too long
    pub lines: Vec<Line>,
}

fn text(bytes: &[u8]) -> String {
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
pub fn wish(event: &Event) -> String {
~~~
~~~rust
fn wish(event: &Event) -> String {
~~~

<!-- edit: agent/src/report.rs -->
~~~rust
        kind => format!("kind {kind}"),
    }
}
~~~
~~~rust
        kind => format!("kind {kind}"),
    }
}

impl Report {
    pub fn add(&mut self, service: &str, event: &Event) {
        let (wish, refused) = (wish(event), event.refused == 1);
        if let Some(line) = self.lines.iter_mut().find(|l| l.wish == wish && l.service == service && l.refused == refused) {
            line.count += 1;
        } else if self.lines.len() == MOST {
            self.dropped += 1;
        } else {
            let (service, by) = (service.to_string(), text(&event.name));
            self.lines.push(Line { service, wish, refused, by, uid: event.uid, count: 1, time: event.time, age: 0.0 });
        }
    }

    pub fn grow_older(&mut self, now: u64) {
        for line in &mut self.lines {
            line.age = now.saturating_sub(line.time) as f64 / 1e6;
        }
    }
}
~~~

<!-- file: agent/src/main.rs -->
~~~rust
//! agent DESK MACHINE KEY STATE: gives the kernel the rules that a person has signed, and tells the desk what the services wanted.
mod btf;
mod desk;
mod kernel;
mod policy;
mod report;
#[path = "../../kernel/src/shared.rs"]
mod shared;

use desk::{Signed, hex, sync};
use ed25519_dalek::VerifyingKey;
use kernel::Kernel;
use policy::Policy;
use report::Report;
use std::error::Error;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

type Result<T> = std::result::Result<T, Box<dyn Error>>;

const EACH: Duration = Duration::from_millis(200);

/// Nanoseconds since the machine has started, as the kernel's half counts them.
fn clock() -> Result<u64> {
    let seconds: f64 = fs::read_to_string("/proc/uptime")?.split(' ').next().unwrap_or_default().parse()?;
    Ok((seconds * 1e9) as u64)
}

struct Agent {
    key: VerifyingKey,
    state: PathBuf,
    kernel: Kernel,
    now: Option<Policy>,
}

impl Agent {
    fn version(&self) -> u32 {
        self.now.as_ref().map_or(0, |policy| policy.version)
    }

    fn take(&mut self, signed: &Signed) -> Result<()> {
        let policy = signed.open(&self.key, self.version())?;
        self.keep(signed)?;
        self.kernel.apply(&policy)?;
        println!("version {} is in the kernel", policy.version);
        self.now = Some(policy);
        Ok(())
    }

    /// The whole file or none of it: half a policy would leave the machine without rules at the next start.
    fn keep(&self, signed: &Signed) -> Result<()> {
        let new = self.state.join("policy.new");
        fs::write(&new, serde_json::to_vec(signed)?)?;
        fs::File::open(&new)?.sync_all()?;
        Ok(fs::rename(new, self.state.join("policy"))?)
    }

    /// What we had the last time holds again before anybody has called the desk. It's checked like a new one.
    fn remember(&mut self) -> Result<()> {
        match fs::read(self.state.join("policy")) {
            Ok(old) => self.take(&serde_json::from_slice(&old)?),
            Err(_) => Ok(()),
        }
    }

    /// The name of a service. An event can be from the moment before the last change, and then we don't guess.
    fn service(&self, number: u32) -> &str {
        let policy = self.now.as_ref().filter(|policy| policy.version == number >> 8);
        policy.and_then(|policy| policy.services.get((number & 255) as usize)).map_or("?", |service| &service.name)
    }
}

fn main() -> Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [address, machine, key, state] = &args[..] else { return Err("agent DESK MACHINE KEY STATE".into()) };
    let address = address.parse()?;
    let key = VerifyingKey::from_bytes(&hex(&fs::read_to_string(key)?)?)?;
    let mut agent = Agent { key, state: state.into(), kernel: Kernel::load("/lab/kernel.o")?, now: None };
    agent.remember()?;
    println!("ready");

    let mut report = Report { machine: machine.clone(), ..Report::default() };
    let mut last = String::new(); // the last trouble. We don't say the same thing five times a second
    loop {
        let begin = Instant::now();
        while let Some(event) = agent.kernel.next() {
            report.add(agent.service(event.rule.service), &event);
        }
        report.version = agent.version();
        report.lost = agent.kernel.lost()?;
        report.grow_older(clock()?);
        let trouble = match sync(&address, &report) {
            Err(error) => format!("trouble with the desk: {error}"),
            Ok(answer) => {
                report.lines.clear(); // only now, because the desk has them
                answer
                    .and_then(|signed| agent.take(&signed).err())
                    .map_or(String::new(), |error| format!("not what the desk gave us: {error}"))
            }
        };
        if trouble != last {
            println!("{}", if trouble.is_empty() { "all is well again" } else { &trouble });
            last = trouble;
        }
        std::thread::sleep(EACH.saturating_sub(begin.elapsed()));
    }
}
~~~

Look at the order in `take`. First, it checks *everything*: the signature, the version, and what's in there. Then it writes the policy to the disk. Then it changes the kernel. If the power goes out in between, the disk has the newer one, and the next start repairs the rest. The other way round, the next start would bring back the older one.

And look at when `report.lines` is emptied: only after the desk has answered. If it's away, the lines wait. The same wish a thousand times is one line, so they can wait for long.

<!-- edit: build.sh -->
~~~bash
# build.sh: builds the kernel's half and the other half into bin/.
~~~
~~~bash
# build.sh: builds the kernel's half, the agent and the desk into bin/.
~~~

<!-- edit: build.sh -->
~~~bash
(cd kernel && PATH="$PWD/../bin:$PATH" RUSTC_BOOTSTRAP=1 cargo build --release "${@:--q}")
~~~
~~~bash
(cd kernel && PATH="$PWD/../bin:$PATH" RUSTC_BOOTSTRAP=1 cargo build --release "${@:--q}")
(cd desk && CGO_ENABLED=0 go build -trimpath -o ../bin/desk .)
~~~

### Step 4. A key, and a signed policy

<!-- run: mkdir -p keys signed && (cd desk && go build -trimpath -o ../bin/desk .) && bin/desk key keys/ada && bin/desk sign keys/ada.secret policies/shop.json > signed/tries-1.json && sed 's#"/srv/tries", ##' policies/shop.json > target/shop.json && mv target/shop.json policies/shop.json && bin/desk sign keys/ada.secret policies/shop.json > signed/shop-1.json && sed 's/"version": 1/"version": 2/; s#"/bin/wc"#"/bin/wc", "/bin/date"#' policies/shop.json > target/2.json && bin/desk sign keys/ada.secret target/2.json > signed/shop-2.json && ls keys signed -->

~~~bash
mkdir -p keys signed && (cd desk && go build -trimpath -o ../bin/desk .)
bin/desk key keys/ada
bin/desk sign keys/ada.secret policies/shop.json > signed/tries-1.json
sed 's#"/srv/tries", ##' policies/shop.json > target/shop.json && mv target/shop.json policies/shop.json
bin/desk sign keys/ada.secret policies/shop.json > signed/shop-1.json
sed 's/"version": 1/"version": 2/; s#"/bin/wc"#"/bin/wc", "/bin/date"#' policies/shop.json > target/2.json
bin/desk sign keys/ada.secret target/2.json > signed/shop-2.json
ls keys signed
~~~

~~~text
$ mkdir -p keys signed && (cd desk && go build -trimpath -o ../bin/desk .)
$ bin/desk key keys/ada
$ bin/desk sign keys/ada.secret policies/shop.json > signed/tries-1.json
$ sed 's#"/srv/tries", ##' policies/shop.json > target/shop.json && mv target/shop.json policies/shop.json
$ bin/desk sign keys/ada.secret policies/shop.json > signed/shop-1.json
$ sed 's/"version": 1/"version": 2/; s#"/bin/wc"#"/bin/wc", "/bin/date"#' policies/shop.json > target/2.json
$ bin/desk sign keys/ada.secret target/2.json > signed/shop-2.json
$ ls keys signed
keys:
ada.public
ada.secret

signed:
shop-1.json
shop-2.json
tries-1.json
~~~

`keys/ada.secret` is in your `.gitignore`. In a company, this key would be in a device that never gives it away, and there would be two people with one each. In [Identity and access](../../03-identity-and-access/README.md), you've built what makes that possible.

<!-- run: set -o pipefail && cargo fmt --all && gofmt -l desk && cargo clippy -q --all-targets -- -D warnings && cargo test -q -p agent 2>&1 | grep 'test result' && (cd desk && go vet ./... && go test ./...) | sed 's/\t[0-9.]*s$//;s/(cached)//' -->

~~~bash
cargo fmt --all && gofmt -l desk
cargo clippy -q --all-targets -- -D warnings
cargo test -q -p agent 2>&1 | grep 'test result'
(cd desk && go vet ./... && go test ./...) | sed 's/\t[0-9.]*s$//;s/(cached)//'
~~~

~~~text
$ cargo fmt --all && gofmt -l desk
$ cargo clippy -q --all-targets -- -D warnings
$ cargo test -q -p agent 2>&1 | grep 'test result'
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.06s
$ (cd desk && go vet ./... && go test ./...) | sed 's/\t[0-9.]*s$//;s/(cached)//'
ok  	desk
~~~

One of the agent's tests reads a policy that the *desk's* program has signed. Two languages have to agree on what a signature covers, and that's the kind of thing that breaks on a Friday.

### Step 5. A letter arrives

From now on, the machine needs a desk. So `town.sh` gets some new helpers:

<!-- edit: guest/town.sh -->
~~~bash
start_agent() { # and wait until its policy is in the kernel
    agent "$@" > out/agent.txt 2>&1 & watch=$!
    until grep -q 'is in the kernel' out/agent.txt; do sleep 0.02; kill -0 $watch || { cat out/agent.txt; exit 1; }; done
}
~~~
~~~bash
open_desk() {
    mkdir -p desk-state
    desk serve desk-state ada.public 127.0.0.1:9000 127.0.0.1:9001 >> out/desk.txt 2>&1 & desk=$!
    until wget -q -O - http://127.0.0.1:9001/machines > /dev/null 2>&1; do sleep 0.02; done
}
people() { wget -q -O - "http://127.0.0.1:9001/$1" ${2:+--post-file "$2"}; }
start_agent() { # $1: the name of the machine
    mkdir -p "state-$1"
    agent 127.0.0.1:9000 "$1" ada.public "state-$1" > "out/$1.txt" 2>&1 & agent=$!
    until grep -q '^ready' "out/$1.txt"; do sleep 0.02; kill -0 $agent || { cat "out/$1.txt"; exit 1; }; done
}
~~~

<!-- file: guest/desk.sh -->
~~~bash
# A policy travels from the desk to the kernel, and what the shop wanted travels back.
. ./town.sh
town
open_shop
open_desk
start_agent machine-1
echo "before: $(ask '/report?day=x;id;')"
people policy shop-1.json
sleep 0.5
echo "after: $(ask '/report?day=x;id;')"
sleep 0.5
people machines
people wishes
cat out/desk.txt out/machine-1.txt
~~~

<!-- file: guest/ways.sh -->
~~~bash
# All ways around the policy. $1: how many should be left
. ./town.sh
town
cp tries /srv/
echo old > /tmp/old && chown shop /tmp/old
tries hold /tmp/socket &
open_desk
people policy tries-1.json
start_agent machine-1
sleep 0.5
in_shop /srv/tries all
~~~

<!-- run: ./build.sh && ./vm.sh guest/desk.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json && ./vm.sh guest/ways.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json | grep WORKS -->

~~~bash
./build.sh
./vm.sh guest/desk.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
./vm.sh guest/ways.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json | grep WORKS
~~~

~~~text
$ ./build.sh
$ ./vm.sh guest/desk.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
before: uid=2000(shop) gid=2000
0
version 1 is the newest
after: 0
newest: version 1
machine-1  version 1  lost 0  here
     1  refused  shop  starts /bin/id  on 1
machine-1: shop starts /bin/id, 1 times, by "sh" as user 2000, 70 ms ago
ready
version 1 is in the kernel
$ ./vm.sh guest/ways.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json | grep WORKS
... by an allowed one, under another name    WORKS
leave an empty file                          WORKS
~~~

Before, the attack works. A fraction of a second after a person has published the policy, it doesn't, and the desk knows who has tried what.

### Step 6. Somebody has taken over the desk

Now you play the desk, and you're a bad one. This one gives any answer that you like:

<!-- file: guest/rogue.sh -->
~~~bash
# Somebody has taken over the desk. What can they make the agent do?
. ./town.sh
town
open_shop
open_desk
people policy shop-2.json
start_agent machine-1
sleep 0.5
kill $desk
cat > answer.sh <<'END'
# Plays the desk for one request, and says what's in the file "lie".
while read -r name value && [ "$name" != "$(printf '\r')" ]; do [ "$name" = Content-Length: ] && length=${value%?}; done
head -c "$length" > /dev/null
printf 'HTTP/1.0 200 OK\r\n\r\n'
cat lie
END
echo '{}' > lie
nc -ll -p 9000 -e /bin/sh /lab/answer.sh &
tell() { # $1: what it tells. The lie comes from the input
    echo "- $1:"
    before=$(wc -l < out/machine-1.txt)
    cat > lie.new; mv lie.new lie; sleep 0.7
    echo '{}' > lie; sleep 0.5
    tail -n +$((before + 1)) out/machine-1.txt | grep -v 'all is well'
    echo "  an attack on the shop: $(ask '/report?day=x;id;')"
}
sed 's#/bin/cat#/bin/id#' shop-2.json | tell "a policy with one more program in it"
cat shop-1.json | tell "an older policy, which a person has really signed"
echo '{"policy": 1' | tell "nonsense"
yes '{"policy":' | head -c 3000000 | tell "three megabytes"
echo '{}' | tell "there's nothing new, forever"
~~~

<!-- run: ./vm.sh guest/rogue.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json -->

~~~bash
./vm.sh guest/rogue.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
~~~

~~~text
$ ./vm.sh guest/rogue.sh bin/{kernel.o,agent,desk,shop,tries} guest/town.sh keys/ada.public signed/*.json
version 2 is the newest
- a policy with one more program in it:
not what the desk gave us: the signature is wrong
  an attack on the shop: 0
- an older policy, which a person has really signed:
not what the desk gave us: version 1 isn't newer than ours, 2
  an attack on the shop: 0
- nonsense:
trouble with the desk: invalid type: integer `1`, expected a string at line 1 column 12
  an attack on the shop: 0
- three megabytes:
trouble with the desk: invalid type: map, expected a string at line 2 column 0
  an attack on the shop: 0
- there's nothing new, forever:
  an attack on the shop: 0
~~~

Nothing that it says changes a rule. The second one is the interesting one: *Ada has signed this*, there's nothing wrong with the signature. It's only old.

But look at the last one. A bad desk that says "nothing new" is believed, and forever. Your new and stricter policy never arrives, and nobody on the machine can know that there is one. This is called a *freeze*. A signature can't help against something that isn't said. What helps is an answer that gets old: "this was the newest one at ten o'clock, signed". That needs a key that signs every hour, on some machine. Think about whether you want that, and write your decision into the design.

## Break it

Take away the words before the text, `agent policy v1\n`, in both languages. All your tests with a wrong key still pass. So why are they there?

Imagine that the same key also signs something else, a list of machines perhaps, in JSON, and somebody can choose what's in it. If they can make a text that's a valid list *and* a valid policy, they have Ada's signature for a policy that she has never seen. With the words, a signature for the one can never be one for the other. **It costs one line, and it takes away a whole class of thoughts.** Which of your tests notices if the words are missing on one side?

## Check it

1. The desk checks the signature of a new policy. Would the system be less safe if it didn't?
2. The agents talk to the desk without TLS here. What can somebody on the network do? What can't they do?
3. An agent that somebody has taken over reports a lot of nonsense. What's the worst that comes of it?
4. Ada loses her key. What now?

<details><summary>Answers</summary>

1. No. The agents check it anyway. It's kinder, because Ada sees the mistake at once, and not in 300 logs. If a check is only for comfort, say so in a comment, or else somebody will rely on it one day.
2. Read what the services wanted, hold back a policy, and invent reports. They can't make up a policy. For a real network, use mTLS from [Core 08](../../../../2-core/08-shipping-safely/README.md) in front of it. Then the desk knows which machine is talking, too. That's a leftover risk of this version.
3. It can fill the lists until they're full, and then the wishes of the others are missing on the desk. It can't change a rule. One limit for each machine would be better than one for all.
4. The agents know one public key, and they were given it at their installation. So a new key has to come the same way. Plan that before you need it: two keys from the beginning, one of them in a safe.

</details>

**Explain it:** Somebody says: "We don't need signatures. The desk is in our own network, and only five people may use it."

Commit your work. Look at `git status` first: is `ada.secret` really not in there?

**Read.** [The Update Framework, security goals](https://theupdateframework.github.io/specification/latest/), sections 1.5.2 and 5. Look for "rollback", "freeze" and "mix-and-match". Which of them does your agent stop?
