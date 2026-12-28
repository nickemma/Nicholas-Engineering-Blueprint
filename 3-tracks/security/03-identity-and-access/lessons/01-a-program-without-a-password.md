# 01 A program without a password

## The problem

A worker needs the database, so it needs a password. Where does the password come from? From a vault. And how does the worker open the vault? With another password. You can go on like this for a long time. At the end, there's always one secret that somebody has copied to the machine by hand. It's called **secret zero**, and it's in a file, it's never changed, and it opens everything else.

You can't get rid of it by hiding it better. You get rid of it by asking another question: not "what do you *know*?" but "what *are* you?"

## The mental model

- **Somebody on the machine already knows who you are: the kernel.** It started the program, so it knows which user it runs as and which file it came from. The program can't lie about that, because it isn't asked.
- **An agent asks the kernel, and signs the answer.** The token says "this is the worker", for whom that's meant, and until when. Nobody has to keep it: it's over in 30 seconds.
- **A broker exchanges the token for a key.** It gives a real login to the database, made for this one program a moment ago, that ends by itself.
- **There's still one secret left,** the broker's own. But it's in one place and not in forty, and you'll see how little it can do.

## The pattern

Ask the platform who's calling. Exchange that for a key that lives for seconds. Take the key away yourself when it's over.

## Build it

### Step 1. A token

You've used a library for tokens in Tenancy. This one is small enough to see all of it:

<!-- file: internal/token/token.go -->
~~~go
// Package token signs who somebody is, for whom that's meant, and until when.
package token

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"strings"
	"time"
)

type Claims struct {
	Subject  string    `json:"sub"` // who it is
	Audience string    `json:"aud"` // who may believe it
	Expires  time.Time `json:"exp"`
	ID       string    `json:"jti"` // its own number, so that it can be used up
}

var (
	ErrToken    = errors.New("not a token of ours")
	ErrAudience = errors.New("meant for somebody else")
	ErrExpired  = errors.New("too old")
)

var b64 = base64.RawURLEncoding.Strict()

func Sign(key ed25519.PrivateKey, c Claims) (string, error) {
	body, err := json.Marshal(c)
	if err != nil {
		return "", err
	}
	return b64.EncodeToString(body) + "." + b64.EncodeToString(ed25519.Sign(key, body)), nil
}

// Verify checks the signature before it reads anything. There's one algorithm, and the token can't choose another.
func Verify(key ed25519.PublicKey, text, audience string, now time.Time) (Claims, error) {
	var c Claims
	first, second, _ := strings.Cut(text, ".")
	body, err1 := b64.DecodeString(first)
	signature, err2 := b64.DecodeString(second)
	if err1 != nil || err2 != nil || !ed25519.Verify(key, body, signature) {
		return c, ErrToken
	}
	if err := json.Unmarshal(body, &c); err != nil || c.Subject == "" || c.ID == "" {
		return Claims{}, ErrToken
	}
	if c.Audience != audience {
		return Claims{}, ErrAudience
	}
	if !now.Before(c.Expires) {
		return Claims{}, ErrExpired
	}
	return c, nil
}
~~~

<!-- file: internal/token/token_test.go -->
~~~go
package token

import (
	"crypto/ed25519"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestVerify(t *testing.T) {
	public, private, _ := ed25519.GenerateKey(nil)
	_, other, _ := ed25519.GenerateKey(nil)
	now := time.Now()
	good := Claims{Subject: "worker", Audience: "broker", Expires: now.Add(time.Minute), ID: "1"}
	sign := func(key ed25519.PrivateKey, change func(*Claims)) string {
		c := good
		change(&c)
		text, err := Sign(key, c)
		if err != nil {
			t.Fatal(err)
		}
		return text
	}
	fine := sign(private, func(*Claims) {})
	body, signature, _ := strings.Cut(fine, ".")
	for name, c := range map[string]struct {
		text string
		want error
	}{
		"good":               {fine, nil},
		"another key":        {sign(other, func(*Claims) {}), ErrToken},
		"for somebody else":  {sign(private, func(c *Claims) { c.Audience = "backup" }), ErrAudience},
		"too old":            {sign(private, func(c *Claims) { c.Expires = now }), ErrExpired},
		"nobody":             {sign(private, func(c *Claims) { c.Subject = "" }), ErrToken},
		"without a number":   {sign(private, func(c *Claims) { c.ID = "" }), ErrToken},
		"another body":       {sign(private, func(c *Claims) { c.Subject = "billing" })[:len(body)] + "." + signature, ErrToken},
		"no signature":       {body + ".", ErrToken},
		"nothing":            {"", ErrToken},
		"a third part":       {fine + ".x", ErrToken},
		"written in another": {body + "=." + signature, ErrToken},
	} {
		if _, err := Verify(public, c.text, "broker", now); !errors.Is(err, c.want) {
			t.Errorf("%s: %v, not %v", name, err, c.want)
		}
	}
}
~~~

Three things in it stop the well-known mistakes. The signature is checked *before* anybody reads what's inside. There's no field for the algorithm, so nobody can ask for a weaker one. And `Strict` allows only one way to write a token, as you know from two parsers that disagree.

### Step 2. The agent asks the kernel

<!-- file: cmd/agent/main.go -->
~~~go
// agent runs on every machine. A program connects to its socket and asks "who am I?". The kernel says who's asking.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"os"
	"strings"
	"syscall"
	"time"

	"keys/internal/token"
)

// entry says: a program with this hash, started by this user, is this workload.
type entry struct {
	Subject string `json:"subject"`
	User    uint32 `json:"user"`
	SHA256  string `json:"sha256"`
}

func main() {
	socket := flag.String("socket", "run/agent.sock", "where programs ask")
	entries := flag.String("entries", "entries.json", "who is who")
	life := flag.Duration("life", 30*time.Second, "how long a token is good for")
	flag.Parse()
	var known []entry
	data, err := os.ReadFile(*entries)
	if err == nil {
		err = json.Unmarshal(data, &known)
	}
	if err != nil {
		log.Fatal(err)
	}
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		log.Fatal(err)
	}
	if err := os.WriteFile("run/agent.pub", public, 0o644); err != nil {
		log.Fatal(err)
	}
	os.Remove(*socket)
	l, err := net.ListenUnix("unix", &net.UnixAddr{Name: *socket, Net: "unix"})
	if err != nil {
		log.Fatal(err)
	}
	for {
		c, err := l.AcceptUnix()
		if err != nil {
			log.Fatal(err)
		}
		go answer(c, known, private, *life)
	}
}

func answer(c *net.UnixConn, known []entry, private ed25519.PrivateKey, life time.Duration) {
	defer c.Close()
	c.SetDeadline(time.Now().Add(time.Second))
	audience := make([]byte, 100)
	n, _ := c.Read(audience)
	who, pid, err := caller(c, known)
	if err != nil {
		log.Printf("refused pid %d: %v", pid, err)
		fmt.Fprint(c, "refused")
		return
	}
	text, err := token.Sign(private, token.Claims{Subject: who, Audience: strings.TrimSpace(string(audience[:n])), Expires: time.Now().Add(life), ID: rand.Text()})
	if err != nil {
		log.Print(err)
		return
	}
	log.Printf("pid %d is %s", pid, who)
	fmt.Fprint(c, text)
}

// caller asks the kernel who's at the other end, and looks at the program itself. Nothing here comes from the program's own words.
func caller(c *net.UnixConn, known []entry) (string, int32, error) {
	raw, err := c.SyscallConn()
	if err != nil {
		return "", 0, err
	}
	var peer *syscall.Ucred
	var perr error
	if err := raw.Control(func(fd uintptr) {
		peer, perr = syscall.GetsockoptUcred(int(fd), syscall.SOL_SOCKET, syscall.SO_PEERCRED)
	}); err != nil {
		return "", 0, err
	}
	if perr != nil {
		return "", 0, perr
	}
	program, err := os.Open(fmt.Sprintf("/proc/%d/exe", peer.Pid))
	if err != nil {
		return "", peer.Pid, err
	}
	defer program.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, program); err != nil {
		return "", peer.Pid, err
	}
	for _, e := range known {
		if e.User == peer.Uid && e.SHA256 == hex.EncodeToString(hash.Sum(nil)) {
			return e.Subject, peer.Pid, nil
		}
	}
	return "", peer.Pid, fmt.Errorf("user %d with a program that nobody knows", peer.Uid)
}
~~~

`SO_PEERCRED` is the whole trick. When a program connects to a Unix socket, the kernel writes down its process number and its user. The agent reads that, opens `/proc/PID/exe`, which is the program's file itself, and calculates its hash. SPIRE's agent does the same thing, and then asks Kubernetes about the container.

### Step 3. A login that dies

<!-- file: internal/logins/logins.go -->
~~~go
// Package logins makes database logins that live for seconds, and takes them away again.
package logins

import (
	"context"
	"crypto/rand"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

type Login struct {
	User     string    `json:"user"`
	Password string    `json:"password"`
	Until    time.Time `json:"until"`
}

type Maker struct{ DB *pgxpool.Pool }

// Make gives a new login the rights of one role.
func (m Maker) Make(ctx context.Context, workload, role string, life time.Duration) (Login, error) {
	l := Login{User: "tmp_" + workload + "_" + strings.ToLower(rand.Text()[:10]), Password: rand.Text(), Until: time.Now().Add(life).Truncate(time.Second)}
	// rand.Text has only A-Z and 2-7, so there's nothing in it that would have to be quoted.
	_, err := m.DB.Exec(ctx, fmt.Sprintf("CREATE ROLE %s LOGIN PASSWORD '%s' VALID UNTIL '%s' IN ROLE %s CONNECTION LIMIT 5",
		pgx.Identifier{l.User}.Sanitize(), l.Password, l.Until.UTC().Format(time.RFC3339), pgx.Identifier{role}.Sanitize()))
	return l, err
}

// Sweep ends what's too old: first the login, then its open sessions, then the role itself.
func (m Maker) Sweep(ctx context.Context) (int, error) {
	rows, err := m.DB.Query(ctx, `SELECT rolname FROM pg_roles WHERE rolname LIKE 'tmp\_%' AND rolvaliduntil <= now()`)
	if err != nil {
		return 0, err
	}
	old, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return 0, err
	}
	for _, user := range old {
		if err := m.end(ctx, user); err != nil {
			return 0, err
		}
	}
	return len(old), nil
}

func (m Maker) end(ctx context.Context, user string) error {
	if _, err := m.DB.Exec(ctx, "ALTER ROLE "+pgx.Identifier{user}.Sanitize()+" NOLOGIN"); err != nil {
		return err
	}
	if _, err := m.DB.Exec(ctx, "SELECT pg_terminate_backend(pid, 1000) FROM pg_stat_activity WHERE usename = $1", user); err != nil {
		return err
	}
	_, err := m.DB.Exec(ctx, "DROP ROLE "+pgx.Identifier{user}.Sanitize())
	return err
}
~~~

Why does `Sweep` do so much? PostgreSQL has `VALID UNTIL`, so the database could do it alone. Could it? The test asks:

<!-- file: internal/logins/logins_test.go -->
~~~go
package logins

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

func connect(t *testing.T, l Login) (*pgx.Conn, error) {
	t.Helper()
	c, err := pgx.ParseConfig(os.Getenv("BROKER_DB_URL"))
	if err != nil {
		t.Fatal(err)
	}
	c.User, c.Password = l.User, l.Password
	return pgx.ConnectConfig(t.Context(), c)
}

func TestALoginDies(t *testing.T) {
	url := os.Getenv("BROKER_DB_URL")
	if url == "" {
		t.Skip("BROKER_DB_URL isn't set: run . .lab.env")
	}
	pool, err := pgxpool.New(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer pool.Close()
	m := Maker{pool}
	l, err := m.Make(t.Context(), "worker", "can_work", 2*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	c, err := connect(t, l)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(context.Background())
	var n int
	ask := func() error { return c.QueryRow(t.Context(), "SELECT count(*) FROM jobs").Scan(&n) }
	if err := ask(); err != nil {
		t.Fatal(err)
	}
	if err := c.QueryRow(t.Context(), "SELECT count(*) FROM invoices").Scan(&n); err == nil || !strings.Contains(err.Error(), "permission denied") {
		t.Errorf("a worker reads invoices: %v", err)
	}
	time.Sleep(time.Until(l.Until) + 200*time.Millisecond)
	if _, err := connect(t, l); err == nil {
		t.Error("it can still log in")
	} else {
		t.Log("new login:", strings.TrimSpace(err.Error()[strings.LastIndex(err.Error(), "FATAL"):]))
	}
	t.Log("open session, too old, before the sweep:", ask())
	if n, err := m.Sweep(t.Context()); err != nil || n < 1 {
		t.Fatal(n, err)
	}
	if err := ask(); err == nil {
		t.Error("the open session still reads")
	} else {
		t.Log("open session, after the sweep:", err)
	}
}

func TestTheBrokerCantReadAnything(t *testing.T) {
	url := os.Getenv("BROKER_DB_URL")
	if url == "" {
		t.Skip("BROKER_DB_URL isn't set: run . .lab.env")
	}
	c, err := pgx.Connect(t.Context(), url)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close(context.Background())
	for _, try := range []string{"SELECT * FROM invoices", "SELECT * FROM jobs", "SET ROLE can_bill", "ALTER ROLE postgres PASSWORD 'x'", "CREATE ROLE boss SUPERUSER"} {
		if _, err := c.Exec(t.Context(), try); err == nil {
			t.Errorf("the broker may %s", try)
		} else {
			t.Log(try, "->", err)
		}
	}
}
~~~

<!-- run: set -o pipefail && go get github.com/jackc/pgx/v5@v5.11.0 2> /dev/null && go mod tidy && . ./.lab.env && go test -count=1 -v ./internal/... | grep -vE '^(=== RUN|PASS)' -->

~~~bash
go get github.com/jackc/pgx/v5@v5.11.0 2> /dev/null && go mod tidy
. ./.lab.env
go test -count=1 -v ./internal/... | grep -vE '^(=== RUN|PASS)'
~~~

~~~text
$ go get github.com/jackc/pgx/v5@v5.11.0 2> /dev/null && go mod tidy
$ . ./.lab.env
$ go test -count=1 -v ./internal/... | grep -vE '^(=== RUN|PASS)'
    logins_test.go:56: new login: FATAL: password authentication failed for user "tmp_worker_uhu7b2ggx6" (SQLSTATE 28P01)
    logins_test.go:58: open session, too old, before the sweep: <nil>
    logins_test.go:65: open session, after the sweep: FATAL: terminating connection due to administrator command (SQLSTATE 57P01)
--- PASS: TestALoginDies (2.01s)
    logins_test.go:83: SELECT * FROM invoices -> ERROR: permission denied for table invoices (SQLSTATE 42501)
    logins_test.go:83: SELECT * FROM jobs -> ERROR: permission denied for table jobs (SQLSTATE 42501)
    logins_test.go:83: SET ROLE can_bill -> ERROR: permission denied to set role "can_bill" (SQLSTATE 42501)
    logins_test.go:83: ALTER ROLE postgres PASSWORD 'x' -> ERROR: permission denied to alter role (SQLSTATE 42501)
    logins_test.go:83: CREATE ROLE boss SUPERUSER -> ERROR: permission denied to create role (SQLSTATE 42501)
--- PASS: TestTheBrokerCantReadAnything (0.01s)
ok  	keys/internal/logins	2.035s
--- PASS: TestVerify (0.00s)
ok  	keys/internal/token	0.010s
~~~

Read the lines of `TestALoginDies` one by one. After its time, the login can't come in any more. But the session that was **already open goes on reading**: `VALID UNTIL` is only looked at when somebody logs in. Whoever gets a connection in the first second could keep it for a month. So the broker ends the sessions, too, and only then is the login dead.

And look at what the broker may *not* do. It can't read jobs, it can't read invoices, and it can't become one of the roles that it hands out.

### Step 4. The broker

<!-- file: cmd/broker/main.go -->
~~~go
// broker takes a token that says who somebody is, and gives a database login that lives for seconds.
package main

import (
	"context"
	"crypto/ed25519"
	"encoding/json"
	"flag"
	"log"
	"net/http"
	"os"
	"sync"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"keys/internal/logins"
	"keys/internal/token"
)

// What each workload gets. Lesson 02 turns this into a policy.
var roles = map[string]string{"worker": "can_work", "billing": "can_bill"}

type broker struct {
	agent ed25519.PublicKey
	maker logins.Maker
	life  time.Duration

	mu   sync.Mutex
	used map[string]time.Time // numbers of tokens that were used, until they're too old anyway
}

// once says whether this token is new. A token that somebody has copied from the network is worth nothing.
func (b *broker) once(c token.Claims, now time.Time) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	for id, until := range b.used {
		if !now.Before(until) {
			delete(b.used, id)
		}
	}
	if _, seen := b.used[c.ID]; seen {
		return false
	}
	b.used[c.ID] = c.Expires
	return true
}

func (b *broker) login(w http.ResponseWriter, r *http.Request) {
	now := time.Now()
	who, err := token.Verify(b.agent, r.Header.Get("Token"), "broker", now)
	if err != nil {
		log.Printf("refused: %v", err)
		http.Error(w, "refused", http.StatusUnauthorized)
		return
	}
	if !b.once(who, now) {
		log.Printf("refused %s: this token was used before", who.Subject)
		http.Error(w, "refused", http.StatusUnauthorized)
		return
	}
	role, ok := roles[who.Subject]
	if !ok {
		log.Printf("refused %s: there's nothing for it", who.Subject)
		http.Error(w, "refused", http.StatusForbidden)
		return
	}
	l, err := b.maker.Make(r.Context(), who.Subject, role, b.life)
	if err != nil {
		log.Printf("can't make a login for %s: %v", who.Subject, err)
		http.Error(w, "try again", http.StatusServiceUnavailable)
		return
	}
	log.Printf("%s is %s until %s", l.User, who.Subject, l.Until.Format(time.TimeOnly)) // never the password
	w.Header().Set("Cache-Control", "no-store")
	json.NewEncoder(w).Encode(l)
}

func main() {
	address := flag.String("listen", "127.0.0.1:9200", "address")
	key := flag.String("agent-key", "run/agent.pub", "the agent's public key")
	life := flag.Duration("life", 10*time.Second, "how long a login lives")
	flag.Parse()
	public, err := os.ReadFile(*key)
	if err != nil || len(public) != ed25519.PublicKeySize {
		log.Fatal("no public key of the agent: ", err)
	}
	pool, err := pgxpool.New(context.Background(), os.Getenv("BROKER_DB_URL"))
	if err != nil {
		log.Fatal(err)
	}
	b := &broker{agent: public, maker: logins.Maker{DB: pool}, life: *life, used: map[string]time.Time{}}
	go func() {
		for range time.Tick(time.Second) {
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			if n, err := b.maker.Sweep(ctx); err != nil {
				log.Print("sweep: ", err)
			} else if n > 0 {
				log.Printf("ended %d", n)
			}
			cancel()
		}
	}()
	mux := http.NewServeMux()
	mux.HandleFunc("POST /login", b.login)
	log.Fatal((&http.Server{Addr: *address, Handler: mux, ReadHeaderTimeout: 2 * time.Second}).ListenAndServe())
}
~~~

Each token is good for *one* login. If somebody copies it on its way, it has been used by the time they try it.

<!-- file: cmd/broker/main_test.go -->
~~~go
package main

import (
	"crypto/ed25519"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"keys/internal/token"
)

func TestATokenIsGoodForOneLogin(t *testing.T) {
	public, private, _ := ed25519.GenerateKey(nil)
	b := &broker{agent: public, used: map[string]time.Time{}}
	// Nobody has given "guest" anything, so a token that's accepted ends with 403, and one that isn't with 401.
	text, err := token.Sign(private, token.Claims{Subject: "guest", Audience: "broker", Expires: time.Now().Add(time.Minute), ID: "7"})
	if err != nil {
		t.Fatal(err)
	}
	for try, want := range []int{http.StatusForbidden, http.StatusUnauthorized, http.StatusUnauthorized} {
		r := httptest.NewRequest("POST", "/login", nil)
		r.Header.Set("Token", text)
		w := httptest.NewRecorder()
		b.login(w, r)
		if w.Code != want {
			t.Errorf("try %d: %d, not %d", try+1, w.Code, want)
		}
	}
	if b.once(token.Claims{ID: "8", Expires: time.Now()}, time.Now().Add(time.Hour)); len(b.used) != 1 {
		t.Errorf("after an hour, it still remembers %d numbers", len(b.used))
	}
}
~~~

<!-- run: go test -count=1 ./cmd/broker -->

~~~bash
go test -count=1 ./cmd/broker
~~~

~~~text
$ go test -count=1 ./cmd/broker
ok  	keys/cmd/broker	0.008s
~~~

### Step 5. The worker

<!-- file: cmd/worker/main.go -->
~~~go
// worker does a job every second. It has no password, no key and no setting that's secret.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/jackc/pgx/v5"

	"keys/internal/logins"
)

func whoAmI() (string, error) {
	c, err := net.Dial("unix", "run/agent.sock")
	if err != nil {
		return "", err
	}
	defer c.Close()
	if _, err := fmt.Fprint(c, "broker"); err != nil {
		return "", err
	}
	text, err := io.ReadAll(c)
	if err == nil && string(text) == "refused" {
		err = errors.New("the agent doesn't know me")
	}
	return string(text), err
}

func login(ctx context.Context) (*pgx.Conn, time.Time, error) {
	me, err := whoAmI()
	if err != nil {
		return nil, time.Time{}, err
	}
	r, err := http.NewRequestWithContext(ctx, "POST", "http://127.0.0.1:9200/login", nil)
	if err != nil {
		return nil, time.Time{}, err
	}
	r.Header.Set("Token", me)
	answer, err := http.DefaultClient.Do(r)
	if err != nil {
		return nil, time.Time{}, err
	}
	defer answer.Body.Close()
	if answer.StatusCode != http.StatusOK {
		return nil, time.Time{}, fmt.Errorf("the broker says %s", answer.Status)
	}
	var l logins.Login
	if err := json.NewDecoder(answer.Body).Decode(&l); err != nil {
		return nil, time.Time{}, err
	}
	config, err := pgx.ParseConfig(os.Getenv("DB_ADDRESS")) // an address, without a password
	if err != nil {
		return nil, time.Time{}, err
	}
	config.User, config.Password = l.User, l.Password
	c, err := pgx.ConnectConfig(ctx, config)
	return c, time.Now().Add(time.Until(l.Until) / 2), err // the next one at half-time
}

func main() {
	rounds := flag.Int("rounds", 15, "how many seconds to work")
	flag.Parse()
	ctx := context.Background()
	var c *pgx.Conn
	var next time.Time
	for round := range *rounds {
		if time.Now().After(next) {
			fresh, at, err := login(ctx)
			if err != nil {
				log.Print("no new login: ", err)
			} else {
				if c != nil {
					c.Close(ctx)
				}
				c, next = fresh, at
			}
		}
		if c == nil {
			time.Sleep(time.Second)
			continue
		}
		var user string
		var waiting int
		if err := c.QueryRow(ctx, "SELECT current_user, (SELECT count(*) FROM jobs)").Scan(&user, &waiting); err != nil {
			log.Fatal(err)
		}
		fmt.Printf("%2d  %s sees %d jobs\n", round, user, waiting)
		time.Sleep(time.Second)
	}
}
~~~

It asks for a new login at *half-time*. If the broker is away for a moment, the worker has five seconds left to try again, and nobody notices.

<!-- file: ops/entries.sh -->
~~~bash
#!/usr/bin/env bash
# entries.sh: writes entries.json. A workload is a program with this content, started by this user.
set -euo pipefail
cd "$(dirname "$0")/.."
hash=$(sha256sum bin/worker | cut -d' ' -f1)
printf '[{"subject": "worker", "user": %s, "sha256": "%s"}]\n' "$(id -u)" "$hash" > entries.json
~~~

<!-- file: ops/up.sh -->
~~~bash
#!/usr/bin/env bash
# up.sh COMMAND...: starts the agent and the broker, runs the command, and stops them again. Their logs are in run/.
set -euo pipefail
cd "$(dirname "$0")/.."
. ./.lab.env
mkdir -p run
bin/agent 2> run/agent.log & agent=$!
until [[ -S run/agent.sock && -s run/agent.pub ]]; do sleep 0.1; done
sleep 0.2
bin/broker 2> run/broker.log & broker=$!
trap 'kill $agent $broker 2> /dev/null; rm -f run/agent.sock run/agent.pub' EXIT
until curl -s -o /dev/null 127.0.0.1:9200; do sleep 0.1; done
unset BROKER_DB_URL # only the broker needs it
"$@"
~~~

<!-- run: chmod +x ops/*.sh && go vet ./... && go build -o bin/ ./cmd/... && ops/entries.sh && ops/up.sh bin/worker --rounds 12 && grep -v 'refused' run/broker.log | cut -d' ' -f3- -->

~~~bash
chmod +x ops/*.sh
go vet ./... && go build -o bin/ ./cmd/...
ops/entries.sh
ops/up.sh bin/worker --rounds 12
grep -v 'refused' run/broker.log | cut -d' ' -f3-
~~~

~~~text
$ chmod +x ops/*.sh
$ go vet ./... && go build -o bin/ ./cmd/...
$ ops/entries.sh
$ ops/up.sh bin/worker --rounds 12
 0  tmp_worker_5vwilvkjzn sees 2 jobs
 1  tmp_worker_5vwilvkjzn sees 2 jobs
 2  tmp_worker_5vwilvkjzn sees 2 jobs
 3  tmp_worker_5vwilvkjzn sees 2 jobs
 4  tmp_worker_5vwilvkjzn sees 2 jobs
 5  tmp_worker_urasl72ch5 sees 2 jobs
 6  tmp_worker_urasl72ch5 sees 2 jobs
 7  tmp_worker_urasl72ch5 sees 2 jobs
 8  tmp_worker_urasl72ch5 sees 2 jobs
 9  tmp_worker_urasl72ch5 sees 2 jobs
10  tmp_worker_urgehorpzp sees 2 jobs
11  tmp_worker_urgehorpzp sees 2 jobs
$ grep -v 'refused' run/broker.log | cut -d' ' -f3-
tmp_worker_5vwilvkjzn is worker until 15:36:54
tmp_worker_urasl72ch5 is worker until 15:36:59
ended 1
tmp_worker_urgehorpzp is worker until 15:37:04
~~~

Three logins in twelve seconds, and the work never stopped. Search the worker for a password: there's none in its file, in its settings or in its environment. If somebody steals its whole disk, they get nothing.

### Step 6. Try to be the worker

<!-- file: ops/stranger.sh -->
~~~bash
#!/usr/bin/env bash
# stranger.sh: three tries to be the worker, without being it. Needs the agent and the broker: ops/up.sh ops/stranger.sh
ask='import socket
s = socket.socket(socket.AF_UNIX)
s.connect("run/agent.sock")
s.send(b"broker")
print(s.recv(999).decode())'
echo "a script asks the agent who it is: $(python3 -c "$ask")"
cp bin/worker run/copy && echo x >> run/copy
echo "a copy with one more byte:         $(run/copy --rounds 1 2>&1 | cut -d' ' -f3-)"
rm run/copy
made_up=$(printf '{"sub":"worker","aud":"broker","exp":"2099-01-01T00:00:00Z","jti":"1"}' | base64 -w0 | tr '+/' '-_' | tr -d '=')
echo "a token that nobody has signed:    $(curl -s -X POST -H "Token: $made_up.AAAA" 127.0.0.1:9200/login)"
~~~

<!-- run: chmod +x ops/stranger.sh && ops/up.sh ops/stranger.sh && grep refused run/agent.log run/broker.log | sed -E 's/log:[^ ]+ [^ ]+/log:/; s/pid [0-9]+/pid …/; s/user [0-9]+/user …/' -->

~~~bash
chmod +x ops/stranger.sh
ops/up.sh ops/stranger.sh
grep refused run/agent.log run/broker.log | sed -E 's/log:[^ ]+ [^ ]+/log:/; s/pid [0-9]+/pid …/; s/user [0-9]+/user …/'
~~~

~~~text
$ chmod +x ops/stranger.sh
$ ops/up.sh ops/stranger.sh
a script asks the agent who it is: refused
a copy with one more byte:         no new login: the agent doesn't know me
a token that nobody has signed:    refused
$ grep refused run/agent.log run/broker.log | sed -E 's/log:[^ ]+ [^ ]+/log:/; s/pid [0-9]+/pid …/; s/user [0-9]+/user …/'
run/agent.log: refused pid …: user … with a program that nobody knows
run/agent.log: refused pid …: user … with a program that nobody knows
run/broker.log: refused: not a token of ours
~~~

The stranger runs as the *same user*, on the same machine, and still isn't the worker. A copy of the worker with one more byte isn't the worker either.

## Break it

So is it safe? Not from everybody. The agent believes the kernel, and it looks at the *file*. What if the right file does the wrong thing? Our worker reads an address from its environment:

<!-- run: grep -n 'os.Getenv\|flag\.' cmd/worker/main.go -->

~~~bash
grep -n 'os.Getenv\|flag\.' cmd/worker/main.go
~~~

~~~text
$ grep -n 'os.Getenv\|flag\.' cmd/worker/main.go
60:	config, err := pgx.ParseConfig(os.Getenv("DB_ADDRESS")) // an address, without a password
70:	rounds := flag.Int("rounds", 15, "how many seconds to work")
71:	flag.Parse()
~~~

Whoever starts the worker decides where `DB_ADDRESS` points. If it's a server of their own, then the real worker logs in there, and shows it a real password. It's good for ten seconds and one database, but it's real.

That's why an identity says *what* a program is, and never that it's in good hands. In production, the worker runs as a user of its own that nobody can log in as, and the address isn't a setting that anybody can change. How would you close this hole in the lab? (One way: the broker sends the address together with the login. You'll need it for the gate.)

## Check it

1. The agent looks at `/proc/PID/exe` after the program has connected. What could happen in between, if it's very bad luck or very good planning?
2. The broker can't read invoices. Could somebody who has taken over the broker read them anyway?
3. Why does the token live for 30 seconds, although it can only be used once?

<details><summary>Answers</summary>

1. The program ends, and another one gets the same process number. Then the agent would look at the wrong program. Process numbers are given out in turn, so it takes many thousand new processes in a millisecond. Linux has an answer for that, too: `SO_PEERPIDFD` gives you a handle for exactly this process, and not a number.
2. Yes. They make a login with `can_bill`, and use it. The broker can't do it *directly*, but it can become somebody who can. Lesson 03 is about exactly such ways. What have you gained? It's one place to watch, and each login is in its log.
3. If it's lost on the way and never used, then it's still out there. And the broker has to remember each number until the token is too old. With 30 seconds, that's a short list. With a year, it would never get smaller.

</details>

**Explain it:** What's secret zero, and where has it gone in your lab? Why isn't `VALID UNTIL` enough? What does the agent know that the worker can't fake?

**Read.** The SPIFFE project's [*Solving the bottom turtle*](https://spiffe.io/book/), chapters 1 to 3. The turtle in the title is your secret zero.
