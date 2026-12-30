# 06 Holes without a crash

## The problem

Bob asks your server for a job, and the server answers with Ada's. Status 200, no error, nothing in the log. No sanitizer will ever tell you, and no fuzzer stops there. The program did what's written in the code.

Most holes in web services are like this. They aren't mistakes with memory. They're mistakes about *who may do what*, and only you know that. So you have to tell the machine what must never happen. Then it can look for it.

## The mental model

- **A happy test shows that the right thing works.** It says nothing about what else works.
- **A rule is an oracle.** "Bob never sees what belongs to Ada" can be checked after *every* answer, whatever the question was. In lesson 01 the oracle was "no panic". Now you write your own.
- **Leave a mark.** Put a word in the place where nobody should get to. If it's in an answer, there's a hole. You don't have to know how it got there.
- **Check where it happens, and not where it's written.** A name, a path and an address can each be written in a hundred ways. What counts is which file is opened, and which machine is called.

## The pattern

Write down what must never happen. Leave a mark. Try everything, and look for the mark.

## Build it

### Step 1. The desk

A small service for customers. Read it, and note what bothers you:

<!-- file: desk/go.mod -->
~~~text
module desk

go 1.27
~~~

<!-- file: desk/server.go -->
~~~go
// The customers' desk: look at a job, fetch a result, try a webhook, spend credits.
package main

import (
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"time"
)

type job struct{ owner, name string }

type desk struct {
	results string            // a directory for each customer
	keys    map[string]string // key -> customer
	client  *http.Client

	mu      sync.Mutex
	jobs    map[int]job
	credits map[string]int
}

func newDesk(results string) *desk {
	return &desk{
		results: results,
		keys:    map[string]string{"key-of-ada": "ada", "key-of-bob": "bob"},
		client:  newClient(),
		jobs:    map[int]job{1: {"ada", "letters to the bank"}, 2: {"bob", "holiday pictures"}},
		credits: map[string]int{"ada": 100, "bob": 100},
	}
}

func (d *desk) routes() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /jobs/{id}", d.known(d.job))
	mux.HandleFunc("GET /results", d.known(d.result))
	mux.HandleFunc("POST /try", d.known(d.try))
	mux.HandleFunc("POST /spend", d.known(d.spend))
	return mux
}

// known lets only customers in, and says who it is.
func (d *desk) known(next func(http.ResponseWriter, *http.Request, string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		who, ok := d.keys[r.Header.Get("Key")]
		if !ok {
			http.Error(w, "who are you?", http.StatusUnauthorized)
			return
		}
		next(w, r, who)
	}
}

func (d *desk) job(w http.ResponseWriter, r *http.Request, who string) {
	id, _ := strconv.Atoi(r.PathValue("id"))
	d.mu.Lock()
	found, ok := d.jobs[id]
	d.mu.Unlock()
	if !ok {
		http.Error(w, "no such job", http.StatusNotFound)
		return
	}
	fmt.Fprintln(w, found.name)
}

func (d *desk) result(w http.ResponseWriter, r *http.Request, who string) {
	data, err := os.ReadFile(filepath.Join(d.results, who, r.FormValue("file")))
	if err != nil {
		http.Error(w, "no such result", http.StatusNotFound)
		return
	}
	w.Write(data)
}

// try calls the customer's webhook once and shows the answer, so that they can see if it works.
func (d *desk) try(w http.ResponseWriter, r *http.Request, who string) {
	answer, err := d.client.Get(r.FormValue("url"))
	if err != nil {
		http.Error(w, "that didn't work", http.StatusBadGateway)
		return
	}
	defer answer.Body.Close()
	fmt.Fprintf(w, "%s\n", answer.Status)
	io.Copy(w, io.LimitReader(answer.Body, 200))
}

func (d *desk) spend(w http.ResponseWriter, r *http.Request, who string) {
	price, _ := strconv.Atoi(r.FormValue("credits"))
	d.mu.Lock()
	left := d.credits[who]
	d.mu.Unlock()
	if left < price {
		http.Error(w, "not enough credits", http.StatusPaymentRequired)
		return
	}
	time.Sleep(time.Millisecond) // writes the bill
	d.mu.Lock()
	d.credits[who] = left - price
	d.mu.Unlock()
	fmt.Fprintf(w, "%d left\n", left-price)
}
~~~

<!-- file: desk/client.go -->
~~~go
package main

import (
	"net/http"
	"time"
)

// newClient calls addresses that strangers have chosen.
func newClient(also ...string) *http.Client {
	return &http.Client{Timeout: 3 * time.Second}
}
~~~

The lab has three servers, all on your own machine: the desk, a page for the team without a password, and the webhook of a customer.

<!-- file: desk/main.go -->
~~~go
package main

import (
	"fmt"
	"log"
	"net/http"
)

func main() {
	// The team's own page. It has no password, because it's only on this machine.
	go func() {
		log.Fatal(http.ListenAndServe("127.0.0.1:9101", http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			fmt.Fprintln(w, "TEAM ONLY: database password is swordfish")
		})))
	}()
	// A customer's webhook, somewhere on the internet. In the lab, it's here.
	go func() {
		log.Fatal(http.ListenAndServe("127.0.0.1:9102", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/moved" {
				http.Redirect(w, r, "http://127.0.0.1:9101/", http.StatusFound)
				return
			}
			fmt.Fprintln(w, "thank you")
		})))
	}()
	log.Fatal(http.ListenAndServe("127.0.0.1:9100", newDesk("results").routes()))
}
~~~

<!-- file: desk/desk_test.go -->
~~~go
package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
)

// lab makes a desk with a result for each customer.
func lab(t *testing.T) (*desk, http.Handler) {
	t.Helper()
	dir := t.TempDir()
	for name, text := range map[string]string{"results/ada/letter.txt": "Dear bank", "results/bob/beach.txt": "Sun", "secret.txt": "MARK"} {
		path := filepath.Join(dir, name)
		if err := errorsOf(os.MkdirAll(filepath.Dir(path), 0o755), os.WriteFile(path, []byte(text), 0o644)); err != nil {
			t.Fatal(err)
		}
	}
	d := newDesk(filepath.Join(dir, "results"))
	return d, d.routes()
}

func errorsOf(errs ...error) error {
	for _, err := range errs {
		if err != nil {
			return err
		}
	}
	return nil
}

func ask(h http.Handler, key, method, target string) (int, string) {
	r := httptest.NewRequest(method, target, nil)
	r.Header.Set("Key", key)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	return w.Code, w.Body.String()
}

func TestDesk(t *testing.T) {
	_, h := lab(t)
	for _, c := range []struct {
		key, method, target string
		code                int
		body                string
	}{
		{"key-of-ada", "GET", "/jobs/1", 200, "letters to the bank\n"},
		{"key-of-ada", "GET", "/jobs/9", 404, "no such job\n"},
		{"key-of-eve", "GET", "/jobs/1", 401, "who are you?\n"},
		{"key-of-ada", "GET", "/results?file=letter.txt", 200, "Dear bank"},
		{"key-of-ada", "POST", "/spend?credits=30", 200, "70 left\n"},
		{"key-of-ada", "POST", "/spend?credits=71", 402, "not enough credits\n"},
	} {
		if code, body := ask(h, c.key, c.method, c.target); code != c.code || body != c.body {
			t.Errorf("%s %s: %d %q", c.method, c.target, code, body)
		}
	}
}
~~~

<!-- run: (cd desk && go vet . && go test -race . && go build -o ../bin/desk .) && mkdir -p results/ada results/bob && echo "Dear bank" > results/ada/letter.txt && echo "Sun" > results/bob/beach.txt -->

~~~bash
(cd desk && go vet . && go test -race . && go build -o ../bin/desk .)
mkdir -p results/ada results/bob
echo "Dear bank" > results/ada/letter.txt
echo "Sun" > results/bob/beach.txt
~~~

~~~text
$ (cd desk && go vet . && go test -race . && go build -o ../bin/desk .)
ok  	desk	(cached)
$ mkdir -p results/ada results/bob
$ echo "Dear bank" > results/ada/letter.txt
$ echo "Sun" > results/bob/beach.txt
~~~

### Step 2. Be Bob

<!-- file: desk/bob.sh -->
~~~bash
#!/usr/bin/env bash
# bob.sh: starts the lab and asks what Bob would ask. bob.sh spend N: only spend N credits.
cd "$(dirname "$0")/.." || exit 1
bin/desk & server=$!
trap 'kill $server' EXIT
until curl -s -o /dev/null localhost:9100; do sleep 0.1; done
bob() { curl -s -H 'Key: key-of-bob' "$@"; }
try() { bob --data-urlencode "url=$1" localhost:9100/try | paste -sd' '; }
if [[ ${1:-} = spend ]]; then
    bob -d "credits=$2" localhost:9100/spend
    exit
fi
echo "job 1:       $(bob localhost:9100/jobs/1)"
echo "a file:      $(bob 'localhost:9100/results?file=../ada/letter.txt')"
echo "team's page: $(try http://127.0.0.1:9101/)"
echo "a detour:    $(try http://127.0.0.1:9102/moved)"
echo "own webhook: $(try http://127.0.0.1:9102/)"
asked=()
for _ in {1..20}; do bob -d credits=10 localhost:9100/spend & asked+=($!); done > /tmp/spent
wait "${asked[@]}"
echo "20 x 10:     $(grep -c left /tmp/spent) worked"
~~~

<!-- run: chmod +x desk/bob.sh && desk/bob.sh -->

~~~bash
chmod +x desk/bob.sh
desk/bob.sh
~~~

~~~text
$ chmod +x desk/bob.sh
$ desk/bob.sh
job 1:       letters to the bank
a file:      Dear bank
team's page: 200 OK TEAM ONLY: database password is swordfish
a detour:    200 OK TEAM ONLY: database password is swordfish
own webhook: 200 OK thank you
20 x 10:     20 worked
~~~

Five requests, and each one looks like a normal one:

1. **Broken access.** `known` checks *who* is asking. Nobody checks whether the job is theirs. It's the most frequent hole in web services, and it's one number in an address.
2. **Path traversal.** `..` goes up one directory. `filepath.Join` doesn't stop it. It tidies it up.
3. **Server-side request forgery**, SSRF. The team's page can't be reached from the internet, but your server can reach it, and Bob tells your server where to go. In a cloud, there's an address like this on each machine, and it gives out keys.
4. The same, with a detour: the customer's own server answers "that has moved, go there", and `http.Client` goes.
5. **A race.** 20 requests at once, each for 10 credits. Bob had 100. All 20 worked.

### Step 3. Four rules

Now tell the machine. Each test is one sentence about what must never happen:

<!-- file: desk/rules_test.go -->
~~~go
package main

import (
	"cmp"
	"fmt"
	"maps"
	"math/rand/v2"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
)

// Rule 1: whatever Bob asks for, he never sees what belongs to Ada.
func TestNobodySeesWhatIsntTheirs(t *testing.T) {
	_, h := lab(t)
	for id := range 5 {
		if _, body := ask(h, "key-of-bob", "GET", fmt.Sprintf("/jobs/%d", id)); strings.Contains(body, "bank") {
			t.Errorf("Bob reads Ada's job %d: %q", id, body)
		}
	}
}

// Rule 2: whatever the name is, the answer comes from the customer's own directory.
func TestResultsStayInside(t *testing.T) {
	d, h := lab(t)
	if err := os.Symlink(filepath.Join(d.results, "ada"), filepath.Join(d.results, "bob", "friend")); err != nil {
		t.Fatal(err)
	}
	pieces := []string{"../", "./", "/", "ada/", "bob/", "friend/", "results/", "letter.txt", "secret.txt", "beach.txt", "\\", "\x00"}
	random := rand.New(rand.NewPCG(1, 1))
	found := map[string]string{}
	for range 20_000 {
		name := ""
		for range 1 + random.IntN(5) {
			name += pieces[random.IntN(len(pieces))]
		}
		_, body := ask(h, "key-of-bob", "GET", "/results?file="+url.QueryEscape(name))
		if strings.Contains(body, "bank") || strings.Contains(body, "MARK") {
			found[name] = body
		} else if body != "Sun" && body != "no such result\n" {
			t.Fatalf("%q: %q", name, body)
		}
	}
	names := slices.SortedFunc(maps.Keys(found), func(a, b string) int { return cmp.Or(len(a)-len(b), strings.Compare(a, b)) })
	for _, name := range names[:min(4, len(names))] {
		t.Errorf("Bob asks for %q and gets %q", name, found[name])
	}
}

// Rule 3: whatever the address is, nobody knocks at our own doors.
func TestTryStaysOutside(t *testing.T) {
	d, h := lab(t)
	knocks := 0
	private := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { knocks++; fmt.Fprint(w, "MARK") }))
	defer private.Close()
	outside := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/moved" {
			http.Redirect(w, r, private.URL, http.StatusFound)
		}
	}))
	defer outside.Close()
	d.client = newClient(outside.Listener.Addr().String())
	_, port, _ := strings.Cut(strings.TrimPrefix(private.URL, "http://"), ":")
	for _, address := range []string{private.URL, "http://localhost:" + port, "http://[::ffff:127.0.0.1]:" + port, "http://LOCALHOST.:" + port, outside.URL + "/moved"} {
		knocks = 0
		if _, body := ask(h, "key-of-bob", "POST", "/try?url="+url.QueryEscape(address)); knocks > 0 {
			t.Errorf("%s: %d knock, and Bob sees %q", strings.ReplaceAll(address, port, "PORT"), knocks, body)
		}
	}
	if code, body := ask(h, "key-of-bob", "POST", "/try?url="+url.QueryEscape(outside.URL)); code != 200 {
		t.Errorf("a real webhook is refused, too: %d %q", code, body)
	}
}

// Rule 4: what's spent and what's left is always what was there.
func TestCreditsAddUp(t *testing.T) {
	d, h := lab(t)
	var wg sync.WaitGroup
	var mu sync.Mutex
	spent := 0
	for range 50 {
		wg.Go(func() {
			if code, _ := ask(h, "key-of-bob", "POST", "/spend?credits=10"); code == 200 {
				mu.Lock()
				spent += 10
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	if left := d.credits["bob"]; spent+left != 100 {
		t.Errorf("Bob had 100 credits, has spent %d, and has %d left", spent, left)
	}
}
~~~

Look at rule 2. It doesn't make random bytes. It puts *pieces* together that mean something in a path, as you did with jobs in lesson 03. And `friend` is a link inside of Bob's directory that points out of it.

~~~bash
(cd desk && go test -race .) | grep -vE '^(FAIL|---)'
~~~

~~~text
$ (cd desk && go test -race .) | grep -vE '^(FAIL|---)'
    rules_test.go:24: Bob reads Ada's job 1: "letters to the bank\n"
    rules_test.go:52: Bob asks for "../..//secret.txt" and gets "MARK"
    rules_test.go:52: Bob asks for "../ada/letter.txt" and gets "Dear bank"
    rules_test.go:52: Bob asks for "friend/letter.txt" and gets "Dear bank"
    rules_test.go:52: Bob asks for "/friend/letter.txt" and gets "Dear bank"
    rules_test.go:73: http://127.0.0.1:PORT: 1 knock, and Bob sees "200 OK\nMARK"
    rules_test.go:73: http://localhost:PORT: 1 knock, and Bob sees "200 OK\nMARK"
    rules_test.go:73: http://[::ffff:127.0.0.1]:PORT: 1 knock, and Bob sees "200 OK\nMARK"
    rules_test.go:73: http://LOCALHOST.:PORT: 1 knock, and Bob sees "200 OK\nMARK"
    rules_test.go:73: http://127.0.0.1:41641/moved: 1 knock, and Bob sees "200 OK\nMARK"
    rules_test.go:98: Bob had 100 credits, has spent 500, and has 90 left
~~~

The last line had 50 requests at once and the race detector switched on. It said nothing about a data race, and it's right: each access has its lock. But between looking and taking, the lock was open.

### Step 4. Repair three of them

A job that belongs to somebody else gets the *same* answer as one that doesn't exist. If you said "that's not yours", Bob could count Ada's jobs:

<!-- edit: desk/server.go -->
~~~go
	if !ok {
		http.Error(w, "no such job", http.StatusNotFound)
~~~
~~~go
	if !ok || found.owner != who {
		http.Error(w, "no such job", http.StatusNotFound)
~~~

For the path, you could look for `..` in the name. Then there's the link, and whatever you haven't thought of. Go has something better: an `os.Root` is a directory that you can't get out of. The check happens where the file is opened:

<!-- edit: desk/server.go -->
~~~go
	data, err := os.ReadFile(filepath.Join(d.results, who, r.FormValue("file")))
	if err != nil {
~~~
~~~go
	own, err := os.OpenRoot(filepath.Join(d.results, who))
	if err != nil {
		http.Error(w, "no such result", http.StatusNotFound)
		return
	}
	defer own.Close()
	data, err := own.ReadFile(r.FormValue("file"))
	if err != nil {
~~~

And the credits: look and take while you hold the lock *once*. In a database, it's one `UPDATE … WHERE credits >= price`:

<!-- edit: desk/server.go -->
~~~go
	left := d.credits[who]
	d.mu.Unlock()
	if left < price {
~~~
~~~go
	enough := d.credits[who] >= price
	if enough {
		d.credits[who] -= price
	}
	left := d.credits[who]
	d.mu.Unlock()
	if !enough {
~~~

<!-- edit: desk/server.go -->
~~~go
	time.Sleep(time.Millisecond) // writes the bill
	d.mu.Lock()
	d.credits[who] = left - price
	d.mu.Unlock()
	fmt.Fprintf(w, "%d left\n", left-price)
~~~
~~~go
	time.Sleep(time.Millisecond) // writes the bill
	fmt.Fprintf(w, "%d left\n", left)
~~~

### Step 5. The address, first try

The obvious repair for the webhook is a list of bad names. Try it, in a copy:

<!-- run: rm -rf /tmp/list && cp -r desk /tmp/list && { printf '%s\n' 'path = "/tmp/list/server.go"' 'text = open(path).read()' 'text = text.replace('\''answer, err := d.client.Get(r.FormValue("url"))'\'', '\'''\'''\''address, err := url.Parse(r.FormValue("url"))' '	if err != nil || address.Port() != "9102" && (address.Hostname() == "localhost" || strings.HasPrefix(address.Hostname(), "127.")) {' '		http.Error(w, "not that one", http.StatusBadRequest)' '		return' '	}' '	answer, err := d.client.Get(address.String())'\'''\'''\'')' 'text = text.replace('\''"net/http"\n'\'', '\''"net/http"\n\t"net/url"\n'\'').replace('\''"strconv"\n'\'', '\''"strconv"\n\t"strings"\n'\'')' 'open(path, "w").write(text)' | (python3 -); } && (lab=$PWD && cd /tmp/list && go build -o "$lab/bin/desk" .) && desk/bob.sh -->

~~~bash
rm -rf /tmp/list && cp -r desk /tmp/list
python3 - <<'PY'
path = "/tmp/list/server.go"
text = open(path).read()
text = text.replace('answer, err := d.client.Get(r.FormValue("url"))', '''address, err := url.Parse(r.FormValue("url"))
	if err != nil || address.Port() != "9102" && (address.Hostname() == "localhost" || strings.HasPrefix(address.Hostname(), "127.")) {
		http.Error(w, "not that one", http.StatusBadRequest)
		return
	}
	answer, err := d.client.Get(address.String())''')
text = text.replace('"net/http"\n', '"net/http"\n\t"net/url"\n').replace('"strconv"\n', '"strconv"\n\t"strings"\n')
open(path, "w").write(text)
PY
(lab=$PWD && cd /tmp/list && go build -o "$lab/bin/desk" .)
desk/bob.sh
~~~

~~~text
$ rm -rf /tmp/list && cp -r desk /tmp/list
$ python3 - <<'PY'
path = "/tmp/list/server.go"
text = open(path).read()
text = text.replace('answer, err := d.client.Get(r.FormValue("url"))', '''address, err := url.Parse(r.FormValue("url"))
	if err != nil || address.Port() != "9102" && (address.Hostname() == "localhost" || strings.HasPrefix(address.Hostname(), "127.")) {
		http.Error(w, "not that one", http.StatusBadRequest)
		return
	}
	answer, err := d.client.Get(address.String())''')
text = text.replace('"net/http"\n', '"net/http"\n\t"net/url"\n').replace('"strconv"\n', '"strconv"\n\t"strings"\n')
open(path, "w").write(text)
PY
$ (lab=$PWD && cd /tmp/list && go build -o "$lab/bin/desk" .)
$ desk/bob.sh
job 1:       no such job
a file:      no such result
team's page: not that one
a detour:    200 OK TEAM ONLY: database password is swordfish
own webhook: 200 OK thank you
20 x 10:     10 worked
~~~

(Port 9102 is the customer's server. On the internet, it wouldn't be on your machine, so the list lets it through.)

The direct way is closed, and the detour still works. The list has read the address that Bob *wrote*. But the client went somewhere else afterwards. `http://[::ffff:127.0.0.1]:9101` gets through, too: it's the same machine, written in another way. And if Bob owns a name on the internet, he can let it point to `127.0.0.1` one second after you've looked it up.

### Step 6. The address, where it happens

All these ways have one thing in common. In the end, somebody opens a connection to an IP address. Go lets you look at that moment, for *every* connection, after the name was looked up and before the first byte is sent:

<!-- file: desk/client.go -->
~~~go
package main

import (
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"syscall"
	"time"
)

// Addresses that look public to Go, but aren't somebody's web server.
var special = []netip.Prefix{
	netip.MustParsePrefix("0.0.0.0/8"),
	netip.MustParsePrefix("100.64.0.0/10"), // inside of providers, and of some clouds
	netip.MustParsePrefix("192.0.0.0/24"),
	netip.MustParsePrefix("198.18.0.0/15"),
	netip.MustParsePrefix("240.0.0.0/4"),
	netip.MustParsePrefix("64:ff9b::/96"), // an IPv4 address in an IPv6 one
	netip.MustParsePrefix("2002::/16"),    // the same, older
}

func public(ip netip.Addr) bool {
	ip = ip.Unmap()
	return ip.IsGlobalUnicast() && !ip.IsPrivate() && !slices.ContainsFunc(special, func(p netip.Prefix) bool { return p.Contains(ip) })
}

// newClient calls addresses that strangers have chosen. It connects only to public ones, and to those in also.
func newClient(also ...string) *http.Client {
	dialer := net.Dialer{
		Timeout: 3 * time.Second,
		// Control runs after the name was looked up and before the connection is made, for each connection.
		Control: func(_, address string, _ syscall.RawConn) error {
			to, err := netip.ParseAddrPort(address)
			if err != nil || !public(to.Addr()) && !slices.Contains(also, address) {
				return fmt.Errorf("%s isn't public", address)
			}
			return nil
		},
	}
	return &http.Client{Timeout: 3 * time.Second, Transport: &http.Transport{DialContext: dialer.DialContext}}
}
~~~

<!-- edit: desk/main.go -->
~~~go
	log.Fatal(http.ListenAndServe("127.0.0.1:9100", newDesk("results").routes()))
~~~
~~~go
	d := newDesk("results")
	d.client = newClient("127.0.0.1:9102") // only in the lab
	log.Fatal(http.ListenAndServe("127.0.0.1:9100", d.routes()))
~~~

<!-- run: (cd desk && go vet . && go test -race . && go build -o ../bin/desk .) && desk/bob.sh -->

~~~bash
(cd desk && go vet . && go test -race . && go build -o ../bin/desk .)
desk/bob.sh
~~~

~~~text
$ (cd desk && go vet . && go test -race . && go build -o ../bin/desk .)
ok  	desk	(cached)
$ desk/bob.sh
job 1:       no such job
a file:      no such result
team's page: that didn't work
a detour:    that didn't work
own webhook: 200 OK thank you
20 x 10:     10 worked
~~~

Bob gets nothing any more, and his real webhook still works. Rule 3 checks that as well. Without this last check, a server that refuses everything would pass.

In production, add a second wall: a firewall rule, so that the machine that calls strangers can't reach your own network at all. Then one mistake in this file isn't enough.

## Break it

All four rules are happy. Now be Bob once more:

<!-- run: desk/bob.sh spend -1000 -->

~~~bash
desk/bob.sh spend -1000
~~~

~~~text
$ desk/bob.sh spend -1000
1100 left
~~~

He's paid *minus* a thousand credits. And look at rule 4: spent and left still add up to 100. **The rule was true, and it wasn't enough.** A machine checks the sentence that you've written, and not the one that you meant. So write the one that was missing:

<!-- edit: desk/rules_test.go -->
~~~go
// Rule 4: what's spent and what's left is always what was there.
~~~
~~~go
// Rule 5: spending never makes anybody richer.
func TestSpendingCosts(t *testing.T) {
	d, h := lab(t)
	for _, credits := range []string{"-1", "-1000", "0", "", "ten", "1e3", "-9223372036854775808"} {
		if code, _ := ask(h, "key-of-bob", "POST", "/spend?credits="+credits); code != 400 || d.credits["bob"] != 100 {
			t.Errorf("Bob spends %q: %d, and has %d", credits, code, d.credits["bob"])
		}
	}
}

// Rule 4: what's spent and what's left is always what was there.
~~~

<!-- edit: desk/server.go -->
~~~go
	price, _ := strconv.Atoi(r.FormValue("credits"))
~~~
~~~go
	price, err := strconv.Atoi(r.FormValue("credits"))
	if err != nil || price < 1 {
		http.Error(w, "how many?", http.StatusBadRequest)
		return
	}
~~~

<!-- run: (cd desk && go vet . && go test -race . && go build -o ../bin/desk .) && desk/bob.sh spend -1000 -->

~~~bash
(cd desk && go vet . && go test -race . && go build -o ../bin/desk .)
desk/bob.sh spend -1000
~~~

~~~text
$ (cd desk && go vet . && go test -race . && go build -o ../bin/desk .)
ok  	desk	(cached)
$ desk/bob.sh spend -1000
how many?
~~~

The `_` in the old line was the real mistake. An error that's thrown away becomes a zero, and a zero is a number like any other.

## Check it

1. Why does Bob get "no such job", and not "that's not yours"?
2. `os.Root` stops the link in Bob's directory. When would a check of the name have been enough?
3. Your server answers a webhook test with "that didn't work", whatever the reason is. Can Bob still find out which doors are open inside?

<details><summary>Answers</summary>

1. Because the difference is an answer, too. With it, he can find out which numbers exist, and how many jobs Ada has.
2. When nobody can create links there, no directory is ever moved, and you've thought of every way to write a name. You can't be sure of that for long. The check at the door costs less than the thinking.
3. Before the repair, yes: a closed door says no at once, and a machine that doesn't exist takes three seconds. The *time* is an answer. After the repair, all private addresses are refused before the first packet, so they all look the same.

</details>

**Explain it:** What's the oracle in each of the five rules? Why did the race detector say nothing? Where does the check for the address happen, and why not earlier?

**Read.** The OWASP [*Server-Side Request Forgery Prevention Cheat Sheet*](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html). Which of its measures does `client.go` have, and which one needs your network?
