# 02 Who are you?

## The problem

The caller writes `X-Person: 21` and is customer 21. Anybody can write that.

So you need a login. It looks like an afternoon's work: a table with passwords, a cookie, done. But this is the part of an application that strangers try first, all day, with programs. They have lists with a billion passwords from other sites, and they'll try them on yours.

## The mental model

- **Your password table will be stolen one day.** Plan for it. What's in it must be useless to the thief for as long as possible.
- **A guess has to be expensive, and not only for you.** A normal hash is made to be fast: a graphics card tries billions a second. **Argon2id** is made to be slow and to need memory, and graphics cards are short of memory per guess.
- **What's expensive for the thief is expensive for you.** Each login takes 19 MiB and a core. A thousand logins at the same time are an attack, even if every password is right.
- **A session is a second, short-lived password.** Whoever has the token is logged in. So the database only gets its hash.
- **The browser sends the cookie along with every request to your site, no matter which page asked for it.** Also if it was somebody else's page.

## The pattern

Answer in the same way, and after the same time, whether the address or the password was wrong. Limit the tries per account, and the hashes at once. Give the cookie every protection that the browser offers. And refuse requests that come from another site.

## Build it

### Step 1. Two changes to the tables

<!-- file: db/migrations/003_accounts.sql -->
~~~sql
ALTER TABLE people ADD COLUMN password_hash text; -- NULL: can't log in
CREATE TABLE sessions (
    token_hash bytea PRIMARY KEY CHECK (octet_length(token_hash) = 32),
    person_id bigint NOT NULL REFERENCES people (id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_by_person ON sessions (person_id);
~~~

The people from the seed have no password, so they can't log in. That's on purpose: `NULL` is a clear answer, and a default password would be a hole.

### Step 2. Passwords that are slow to guess

<!-- run: ops/lab.sh migrate && go get golang.org/x/crypto@v0.60.0 -->

~~~bash
ops/lab.sh migrate
go get golang.org/x/crypto@v0.60.0
~~~

<!-- file: internal/password/password.go -->
~~~go
// Package password keeps passwords in a form that's slow to guess, and needs a lot of memory for every guess.
package password

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"golang.org/x/crypto/argon2"
)

var (
	ErrLength = errors.New("a password has 15 to 200 characters")
	ErrWrong  = errors.New("wrong password")
)

const (
	memory = 19 * 1024 // KiB
	rounds = 2
	form   = "$argon2id$v=19$m=%d,t=%d,p=1$%s$%s"
)

var b64 = base64.RawStdEncoding

// Every hash takes 19 MiB and a core. So no more than four run at once, and the others wait for as long as ctx lets them.
var turns = make(chan struct{}, 4)

func derive(ctx context.Context, password string, salt []byte, m, t uint32) ([]byte, error) {
	select {
	case turns <- struct{}{}:
		defer func() { <-turns }()
		return argon2.IDKey([]byte(password), salt, t, m, 1, 32), nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// Hash gives back what goes into the database: the way it was made, the salt, and the result.
func Hash(ctx context.Context, password string) (string, error) {
	if n := utf8.RuneCountInString(password); n < 15 || n > 200 {
		return "", ErrLength
	}
	salt := make([]byte, 16)
	rand.Read(salt)
	key, err := derive(ctx, password, salt, memory, rounds)
	return fmt.Sprintf(form, memory, rounds, b64.EncodeToString(salt), b64.EncodeToString(key)), err
}

// nobody's password is random. It's made at the start, or else the first unknown address would take twice as long.
var nobody, _ = Hash(context.Background(), rand.Text())

// Check says nil if the password belongs to the hash. For somebody without a hash, it works just as long and then says no.
func Check(ctx context.Context, hash, password string) error {
	known := hash != ""
	if !known {
		hash = nobody
	}
	var m, t uint32
	var rest string
	if _, err := fmt.Sscanf(hash, "$argon2id$v=19$m=%d,t=%d,p=1$%s", &m, &t, &rest); err != nil {
		return fmt.Errorf("a hash that can't be read: %w", err)
	}
	first, second, _ := strings.Cut(rest, "$")
	salt, err1 := b64.DecodeString(first)
	want, err2 := b64.DecodeString(second)
	if err1 != nil || err2 != nil || len(want) != 32 {
		return errors.New("a hash that can't be read")
	}
	got, err := derive(ctx, password, salt, m, t)
	if err != nil {
		return err
	}
	if subtle.ConstantTimeCompare(got, want) != 1 || !known {
		return ErrWrong
	}
	return nil
}
~~~

<!-- file: internal/password/password_test.go -->
~~~go
package password

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
)

const good = "a printer on fire"

func TestCheck(t *testing.T) {
	hash, err := Hash(t.Context(), good)
	if err != nil {
		t.Fatal(err)
	}
	again, _ := Hash(t.Context(), good)
	if hash == again || strings.Contains(hash, good) {
		t.Error("two people with the same password have the same hash, or it's readable")
	}
	for name, c := range map[string]struct {
		hash, password string
		want           error
	}{
		"right":           {hash, good, nil},
		"wrong":           {hash, good + "!", ErrWrong},
		"empty":           {hash, "", ErrWrong},
		"no such account": {"", good, ErrWrong},
	} {
		if err := Check(t.Context(), c.hash, c.password); !errors.Is(err, c.want) {
			t.Errorf("%s: %v, not %v", name, err, c.want)
		}
	}
	if err := Check(t.Context(), "plain text", "plain text"); err == nil || errors.Is(err, ErrWrong) {
		t.Errorf("a broken hash is a fault of ours: %v", err)
	}
	for _, bad := range []string{"", "fourteen chars", strings.Repeat("x", 201)} {
		if _, err := Hash(t.Context(), bad); !errors.Is(err, ErrLength) {
			t.Errorf("%d characters: %v", len(bad), err)
		}
	}
}

func TestWaitsForItsTurn(t *testing.T) {
	for range cap(turns) {
		turns <- struct{}{}
	}
	defer func() {
		for range cap(turns) {
			<-turns
		}
	}()
	ctx, cancel := context.WithTimeout(t.Context(), 20*time.Millisecond)
	defer cancel()
	if _, err := Hash(ctx, good); !errors.Is(err, context.DeadlineExceeded) {
		t.Errorf("a fifth hash at once: %v", err)
	}
}
~~~

What's in here, and why:

- **The hash remembers how it was made.** `m=19456,t=2,p=1` is a part of the text. When computers get faster you raise the numbers, and old hashes still work.
- **The salt is random for each person.** So two people with the same password have different hashes, and nobody can prepare a table of hashes in advance.
- **`turns` lets four hashes run at once.** The fifth waits, until its request gives up. You'll see below what happens without it.
- **`Check` for somebody who doesn't exist takes as long as for everybody else.** Otherwise a stranger could measure who has an account here.
- **At least 15 characters, and no other rules.** No "one digit and one special character": people answer that with `Password1!`. Length helps, and a sentence is easy to remember.

### Step 3. Accounts and sessions

<!-- file: internal/desk/account.go -->
~~~go
package desk

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"errors"
	"strings"
	"time"

	"desk/internal/password"

	"github.com/jackc/pgx/v5"
)

var (
	ErrTaken = errors.New("this address has an account already")
	ErrLogin = errors.New("wrong address or password")
)

// SessionLife is how long a login lasts.
const SessionLife = 14 * 24 * time.Hour

type Person struct {
	ID    int64  `json:"id"`
	Email string `json:"email"`
	Name  string `json:"name"`
	Role  string `json:"role"`
}

func email(text string) string { return strings.ToLower(strings.TrimSpace(text)) }

// Register makes an account. Whoever comes in through this door is a customer: there's no way to ask for more.
func (s *Store) Register(ctx context.Context, address, name, pass string) (int64, error) {
	hash, err := password.Hash(ctx, pass)
	if err != nil {
		return 0, err
	}
	var id int64
	err = s.pool.QueryRow(ctx, `INSERT INTO people (email, name, password_hash) VALUES ($1, $2, $3) RETURNING id`,
		email(address), name, hash).Scan(&id)
	return id, meaning(err)
}

// SetPassword also ends every session of this person: whoever had the old password may still be logged in.
func (s *Store) SetPassword(ctx context.Context, address, pass string) error {
	hash, err := password.Hash(ctx, pass)
	if err != nil {
		return err
	}
	return meaning(pgx.BeginFunc(ctx, s.pool, func(tx pgx.Tx) error {
		var id int64
		if err := tx.QueryRow(ctx, `UPDATE people SET password_hash = $2 WHERE email = $1 RETURNING id`, email(address), hash).Scan(&id); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM sessions WHERE person_id = $1`, id)
		return err
	}))
}

// Login gives back a new session's token. The database only gets the token's hash, so reading the table logs nobody in.
func (s *Store) Login(ctx context.Context, address, pass string) (string, error) {
	var id int64
	var hash string
	err := s.pool.QueryRow(ctx, `SELECT id, coalesce(password_hash, '') FROM people WHERE email = $1`, email(address)).Scan(&id, &hash)
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return "", meaning(err)
	}
	// No such person? Then hash is empty, and this takes as long as for everybody else.
	if err := password.Check(ctx, hash, pass); errors.Is(err, password.ErrWrong) {
		return "", ErrLogin
	} else if err != nil {
		return "", err
	}
	token := rand.Text()
	_, err = s.pool.Exec(ctx, `INSERT INTO sessions (token_hash, person_id, expires_at) VALUES ($1, $2, $3)`,
		hashed(token), id, time.Now().Add(SessionLife))
	return token, err
}

// Who says whose session this is.
func (s *Store) Who(ctx context.Context, token string) (Person, error) {
	var p Person
	err := s.pool.QueryRow(ctx, `
		SELECT p.id, p.email, p.name, p.role FROM sessions s JOIN people p ON p.id = s.person_id
		WHERE s.token_hash = $1 AND s.expires_at > now()`, hashed(token)).Scan(&p.ID, &p.Email, &p.Name, &p.Role)
	return p, meaning(err)
}

func (s *Store) Logout(ctx context.Context, token string) error {
	_, err := s.pool.Exec(ctx, `DELETE FROM sessions WHERE token_hash = $1`, hashed(token))
	return err
}

func hashed(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}
~~~

`Register` has no argument for the role. Whoever comes in through this door is a customer.

Look at `Login`. If there's no such person, `hash` stays empty and the program goes on. It would be so natural to return here, and that would be the mistake. And `SetPassword` throws out all sessions: people change their password because they think that somebody has it.

One line more for the translator, because an address can be taken:

<!-- edit: internal/desk/desk.go -->
~~~go
			return ErrInvalid
~~~
~~~go
			return ErrInvalid
		case "23505": // it's there already
			return ErrTaken
~~~

### Step 4. The door

<!-- file: internal/web/guard.go -->
~~~go
package web

import (
	"crypto/sha256"
	"sync"
	"time"
)

// A guard counts tries, by address. After `most` of them within `window`, it says no until the window is over.
type guard struct {
	most   int
	window time.Duration
	now    func() time.Time

	mu   sync.Mutex
	seen map[[32]byte]tries
}

type tries struct {
	count int
	since time.Time
}

func newGuard() *guard {
	return &guard{most: 10, window: 15 * time.Minute, now: time.Now, seen: map[[32]byte]tries{}}
}

// take counts a try before it's made. If it counted afterwards, a hundred at the same time would all get through.
func (g *guard) take(address string) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	now, key := g.now(), sha256.Sum256([]byte(address))
	if len(g.seen) >= 10_000 { // a flood of made-up addresses mustn't fill the memory
		for k, t := range g.seen {
			if len(g.seen) >= 10_000 || now.Sub(t.since) >= g.window {
				delete(g.seen, k)
			}
		}
	}
	t := g.seen[key]
	if now.Sub(t.since) >= g.window {
		t = tries{since: now}
	}
	t.count++
	g.seen[key] = t
	return t.count <= g.most
}

func (g *guard) forget(address string) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.seen, sha256.Sum256([]byte(address)))
}
~~~

<!-- file: internal/web/account.go -->
~~~go
package web

import (
	"net/http"
	"strings"

	"desk/internal/desk"
)

// The browser keeps this cookie for exactly this host, sends it only over TLS or to localhost, and shows it to no script.
const cookieName = "__Host-session"

func cookie(token string, seconds int) *http.Cookie {
	return &http.Cookie{Name: cookieName, Value: token, Path: "/", MaxAge: seconds, Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode}
}

func (s *server) register(w http.ResponseWriter, r *http.Request, _ desk.Person) error {
	var in struct{ Email, Name, Password string }
	if err := read(w, r, &in); err != nil {
		return err
	}
	id, err := s.store.Register(r.Context(), in.Email, in.Name, in.Password)
	if err != nil {
		return err
	}
	return answer(w, http.StatusCreated, map[string]int64{"id": id})
}

func (s *server) login(w http.ResponseWriter, r *http.Request, _ desk.Person) error {
	var in struct{ Email, Password string }
	if err := read(w, r, &in); err != nil {
		return err
	}
	address := strings.ToLower(strings.TrimSpace(in.Email))
	if !s.guard.take(address) {
		return errTooMany
	}
	token, err := s.store.Login(r.Context(), address, in.Password)
	if err != nil {
		return err
	}
	s.guard.forget(address)
	http.SetCookie(w, cookie(token, int(desk.SessionLife.Seconds())))
	return answer(w, http.StatusCreated, map[string]bool{"ok": true})
}

func (s *server) logout(w http.ResponseWriter, r *http.Request, _ desk.Person) error {
	if c, err := r.Cookie(cookieName); err == nil {
		if err := s.store.Logout(r.Context(), c.Value); err != nil {
			return err
		}
	}
	http.SetCookie(w, cookie("", -1))
	return answer(w, http.StatusOK, map[string]bool{"ok": true})
}

func (s *server) me(w http.ResponseWriter, r *http.Request, who desk.Person) error {
	return answer(w, http.StatusOK, who)
}
~~~

Every word of that cookie is there for a reason:

| Word | What it stops |
|---|---|
| `HttpOnly` | A script in the page can't read it. If one gets in, it can't carry the session away |
| `Secure` | It never goes over a connection that others can read. `localhost` is allowed |
| `SameSite=Lax` | Another site's form or script sends its request without it |
| `__Host-` | The browser takes such a cookie only from this host itself. A neighbour like `blog.example.test` can't plant one for you |

Now the routes. Each of them says whether it's open to strangers. There's no default that somebody could forget to change.

<!-- edit: internal/web/web.go -->
~~~go
)

type server struct{ store *desk.Store }

// An action answers a request, or says what went wrong.
type action func(w http.ResponseWriter, r *http.Request) error

func New(store *desk.Store) http.Handler {
	s := &server{store: store}
	mux := http.NewServeMux()
	for pattern, do := range map[string]action{
		"POST /api/tickets":               s.createTicket,
		"GET /api/tickets/{id}":           s.ticket,
		"POST /api/tickets/{id}/comments": s.comment,
	} {
		mux.HandleFunc(pattern, func(w http.ResponseWriter, r *http.Request) {
			if err := do(w, r); err != nil {
~~~
~~~go
	"desk/internal/password"
)

type server struct {
	store *desk.Store
	guard *guard
}

// An action answers a request of somebody, or says what went wrong.
type action func(w http.ResponseWriter, r *http.Request, who desk.Person) error

// A route says who may use it. There's no route without an answer to that.
type route struct {
	pattern string
	open    bool // for those who aren't logged in, too
	do      action
}

func New(store *desk.Store) http.Handler {
	s := &server{store: store, guard: newGuard()}
	mux := http.NewServeMux()
	for _, route := range s.routes() {
		mux.HandleFunc(route.pattern, func(w http.ResponseWriter, r *http.Request) {
			who, err := s.who(r)
			if err == nil || (route.open && errors.Is(err, errNobody)) {
				err = route.do(w, r, who)
			}
			if err != nil {
~~~

<!-- edit: internal/web/web.go -->
~~~go
	return mux
}

var errRequest = errors.New("can't read the request")
~~~
~~~go
	// A page of somebody else may make your browser send requests here, with your cookie. This refuses those that change something.
	return http.NewCrossOriginProtection().Handler(mux)
}

func (s *server) routes() []route {
	return []route{
		{"POST /api/people", true, s.register},
		{"POST /api/session", true, s.login},
		{"DELETE /api/session", true, s.logout},
		{"GET /api/me", false, s.me},
		{"POST /api/tickets", false, s.createTicket},
		{"GET /api/tickets/{id}", false, s.ticket},
		{"POST /api/tickets/{id}/comments", false, s.comment},
	}
}

func (s *server) who(r *http.Request) (desk.Person, error) {
	c, err := r.Cookie(cookieName)
	if err != nil {
		return desk.Person{}, errNobody
	}
	who, err := s.store.Who(r.Context(), c.Value)
	if errors.Is(err, desk.ErrNotFound) {
		return who, errNobody
	}
	return who, err
}

var (
	errRequest = errors.New("can't read the request")
	errNobody  = errors.New("please log in")
	errTooMany = errors.New("too many tries, please wait a quarter of an hour")
)

var statuses = map[error]int{
	errRequest: 400, desk.ErrInvalid: 400, password.ErrLength: 400, errNobody: 401, desk.ErrLogin: 401,
	desk.ErrNotFound: 404, desk.ErrTaken: 409, errTooMany: 429,
}
~~~

<!-- edit: internal/web/web.go -->
~~~go
	for known, code := range map[error]int{errRequest: 400, desk.ErrInvalid: 400, desk.ErrNotFound: 404} {
~~~
~~~go
	for known, code := range statuses {
~~~

<!-- edit: internal/web/web.go -->
~~~go
func (s *server) createTicket(w http.ResponseWriter, r *http.Request) error {
	who, err := number(r.Header.Get("X-Person")) // Anybody can write anything here. The next lesson ends that.
	if err != nil {
		return err
	}
~~~
~~~go
func (s *server) createTicket(w http.ResponseWriter, r *http.Request, who desk.Person) error {
~~~

<!-- edit: internal/web/web.go -->
~~~go
	id, err := s.store.CreateTicket(r.Context(), who, in.Title, in.Body)
~~~
~~~go
	id, err := s.store.CreateTicket(r.Context(), who.ID, in.Title, in.Body)
~~~

<!-- edit: internal/web/web.go -->
~~~go
func (s *server) ticket(w http.ResponseWriter, r *http.Request) error {
~~~
~~~go
func (s *server) ticket(w http.ResponseWriter, r *http.Request, _ desk.Person) error {
~~~

<!-- edit: internal/web/web.go -->
~~~go
func (s *server) comment(w http.ResponseWriter, r *http.Request) error {
	who, err := number(r.Header.Get("X-Person"))
	if err != nil {
		return err
	}
~~~
~~~go
func (s *server) comment(w http.ResponseWriter, r *http.Request, who desk.Person) error {
~~~

<!-- edit: internal/web/web.go -->
~~~go
	id, err := s.store.AddComment(r.Context(), who, ticket, in.Body)
~~~
~~~go
	id, err := s.store.AddComment(r.Context(), who.ID, ticket, in.Body)
~~~

`CrossOriginProtection` comes with Go. A browser says in `Sec-Fetch-Site` where a request comes from, and a page can't change that. If it's another site and the request would change something, it's refused. `SameSite` would stop most of these, too. But the two fail in different ways, so you want both.

The command gets a second use. Somebody has to give the agents their first password:

<!-- edit: cmd/desk/main.go -->
~~~go
// desk is the help desk's server.
~~~
~~~go
// desk is the help desk's server. "desk password ADDRESS" reads a new password from its input instead.
~~~

<!-- edit: cmd/desk/main.go -->
~~~go
	"errors"
~~~
~~~go
	"errors"
	"io"
~~~

<!-- edit: cmd/desk/main.go -->
~~~go
	"os/signal"
~~~
~~~go
	"os/signal"
	"strings"
~~~

<!-- edit: cmd/desk/main.go -->
~~~go
	server := &http.Server{
		Addr: "127.0.0.1:8090", Handler: web.New(desk.New(pool)),
~~~
~~~go
	store := desk.New(pool)
	if len(os.Args) == 3 && os.Args[1] == "password" {
		pass, err := io.ReadAll(io.LimitReader(os.Stdin, 1024))
		if err == nil {
			err = store.SetPassword(ctx, os.Args[2], strings.TrimRight(string(pass), "\r\n"))
		}
		if err != nil {
			log.Fatal(err)
		}
		return
	}
	server := &http.Server{
		Addr: "127.0.0.1:8090", Handler: web.New(store),
~~~

### Step 5. Tests with a browser's manners

<!-- file: internal/web/web_test.go -->
~~~go
package web

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"testing"

	"desk/internal/desk"
	"desk/internal/testdb"

	"github.com/jackc/pgx/v5/pgxpool"
)

const pass = "a printer on fire"

// A site is a running help desk with a database of its own.
type site struct {
	*httptest.Server
	t     *testing.T
	pool  *pgxpool.Pool
	store *desk.Store
}

func start(t *testing.T) *site {
	t.Helper()
	t.Parallel()
	pool := testdb.New(t)
	store := desk.New(pool)
	s := &site{httptest.NewTLSServer(New(store)), t, pool, store} // with TLS, or else the cookie stays at home
	t.Cleanup(s.Close)
	return s
}

// A browser keeps cookies, like yours.
type browser struct {
	*http.Client
	site *site
}

func (s *site) browser() *browser {
	jar, _ := cookiejar.New(nil)
	return &browser{&http.Client{Transport: s.Client().Transport, Jar: jar}, s}
}

// send makes a request and gives back the status and the answer. in may be nil, a string that's sent as it is, or a value.
func (b *browser) send(method, path string, in any, headers ...string) (int, string) {
	b.site.t.Helper()
	var body []byte
	if text, ok := in.(string); ok {
		body = []byte(text)
	} else if in != nil {
		body, _ = json.Marshal(in)
	}
	r, err := http.NewRequest(method, b.site.URL+path, bytes.NewReader(body))
	if err != nil {
		b.site.t.Fatal(err)
	}
	for i := 0; i < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	answer, err := b.Do(r)
	if err != nil {
		b.site.t.Fatal(err)
	}
	defer answer.Body.Close()
	text, _ := io.ReadAll(answer.Body)
	return answer.StatusCode, string(text)
}

// want is send for those who know which status should come.
func (b *browser) want(status int, method, path string, in any, headers ...string) string {
	b.site.t.Helper()
	got, text := b.send(method, path, in, headers...)
	if got != status {
		b.site.t.Fatalf("%s %s: %d, not %d: %s", method, path, got, status, text)
	}
	return text
}

// member is somebody who's logged in.
func (s *site) member(name, role string) *browser {
	s.t.Helper()
	b := s.browser()
	b.want(201, "POST", "/api/people", map[string]string{"email": name + "@example.test", "name": name, "password": pass})
	if role != "customer" {
		if _, err := s.pool.Exec(s.t.Context(), `UPDATE people SET role = $2 WHERE name = $1`, name, role); err != nil {
			s.t.Fatal(err)
		}
	}
	b.want(201, "POST", "/api/session", map[string]string{"email": name + "@example.test", "password": pass})
	return b
}

func into[T any](t *testing.T, text string) T {
	t.Helper()
	var v T
	if err := json.Unmarshal([]byte(text), &v); err != nil {
		t.Fatalf("%v in %s", err, text)
	}
	return v
}

func mustURL(text string) *url.URL {
	u, err := url.Parse(text)
	if err != nil {
		panic(err)
	}
	return u
}
~~~

<!-- file: internal/web/account_test.go -->
~~~go
package web

import (
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

func TestLoginAndLogout(t *testing.T) {
	s := start(t)
	ada := s.member("ada", "customer")
	if me := ada.want(200, "GET", "/api/me", nil); !strings.Contains(me, `"ada@example.test"`) || strings.Contains(me, "argon2") {
		t.Errorf("who am I? %s", me)
	}
	cookies := ada.Jar.Cookies(mustURL(s.URL))
	if len(cookies) != 1 {
		t.Fatalf("%d cookies", len(cookies))
	}
	stolen := cookies[0]
	ada.want(200, "DELETE", "/api/session", nil)
	ada.want(401, "GET", "/api/me", nil)
	// Logging out has to end the session at the server, not only in this browser.
	thief := s.browser()
	thief.Jar.SetCookies(mustURL(s.URL), []*http.Cookie{stolen})
	thief.want(401, "GET", "/api/me", nil)
}

func TestTheCookie(t *testing.T) {
	s := start(t)
	s.member("ada", "customer")
	r, _ := http.NewRequest("POST", s.URL+"/api/session", strings.NewReader(`{"email": " ADA@example.test", "password": "`+pass+`"}`))
	answer, err := s.browser().Do(r)
	if err != nil {
		t.Fatal(err)
	}
	answer.Body.Close()
	c := answer.Cookies()[0]
	if !c.HttpOnly || !c.Secure || c.SameSite != http.SameSiteLaxMode || c.Domain != "" || c.Path != "/" || !strings.HasPrefix(c.Name, "__Host-") {
		t.Errorf("%+v", c)
	}
	var found int
	if err := s.pool.QueryRow(t.Context(), `SELECT count(*) FROM sessions WHERE position(convert_to($1, 'UTF8') IN token_hash) > 0`, c.Value).Scan(&found); err != nil || found != 0 {
		t.Errorf("the token itself is in the database: %d, %v", found, err)
	}
}

func TestASessionEnds(t *testing.T) {
	s := start(t)
	ada := s.member("ada", "customer")
	if _, err := s.pool.Exec(t.Context(), `UPDATE sessions SET expires_at = now()`); err != nil {
		t.Fatal(err)
	}
	ada.want(401, "GET", "/api/me", nil)
	ada.want(201, "POST", "/api/session", map[string]string{"email": "ada@example.test", "password": pass})
	if err := s.store.SetPassword(t.Context(), "ada@example.test", "another printer on fire"); err != nil {
		t.Fatal(err)
	}
	ada.want(401, "GET", "/api/me", nil)
}

func TestWrongLoginsLookTheSame(t *testing.T) {
	s := start(t)
	s.member("ada", "customer")
	b := s.browser()
	wrong := b.want(401, "POST", "/api/session", map[string]string{"email": "ada@example.test", "password": "not the password"})
	nobody := b.want(401, "POST", "/api/session", map[string]string{"email": "bob@example.test", "password": "not the password"})
	if wrong != nobody {
		t.Errorf("%s isn't %s", wrong, nobody)
	}
}

func TestGuessingStops(t *testing.T) {
	s := start(t)
	s.member("ada", "customer")
	var all sync.WaitGroup
	var tried atomic.Int32
	for range 30 { // at the same time, because that's how it's done
		all.Go(func() {
			if status, _ := s.browser().send("POST", "/api/session", map[string]string{"email": "ada@example.test", "password": "not the password"}); status == 401 {
				tried.Add(1)
			}
		})
	}
	all.Wait()
	if tried.Load() != 10 {
		t.Errorf("%d of 30 guesses were tried", tried.Load())
	}
	s.browser().want(429, "POST", "/api/session", map[string]string{"email": "ada@example.test", "password": pass})
	g, now := newGuard(), time.Now()
	g.now = func() time.Time { return now }
	for range 11 {
		g.take("ada")
	}
	now = now.Add(g.window)
	if !g.take("ada") {
		t.Error("the guard never forgets")
	}
}

func TestAnotherSiteCantAct(t *testing.T) {
	s := start(t)
	ada := s.member("ada", "customer")
	ticket := map[string]string{"title": "My printer", "body": "It's on fire."}
	ada.want(403, "POST", "/api/tickets", ticket, "Sec-Fetch-Site", "cross-site", "Origin", "https://evil.test")
	ada.want(403, "POST", "/api/tickets", ticket, "Origin", "https://evil.test") // an old browser
	ada.want(201, "POST", "/api/tickets", ticket, "Sec-Fetch-Site", "same-origin")
}

func TestRequestsThatAreRefused(t *testing.T) {
	s := start(t)
	b := s.member("ada", "customer")
	person := func(change string) string {
		return `{"email": "bob@example.test", "name": "Bob", "password": "` + pass + `"` + change + `}`
	}
	b.want(400, "POST", "/api/people", person(`, "role": "agent"`)) // nobody makes themselves an agent
	b.want(400, "POST", "/api/people", person(`, "password": "short"`))
	b.want(201, "POST", "/api/people", person(``))
	b.want(409, "POST", "/api/people", person(`, "email": "BOB@example.test"`))
	b.want(400, "POST", "/api/tickets", `{"title": "a", "body": "`+strings.Repeat("x", 70_000)+`"}`)
	b.want(400, "POST", "/api/tickets", `{"title": "a", "body": "b"} {"title": "c"}`)
	b.want(404, "GET", "/api/tickets/0", nil)
	b.want(404, "GET", "/api/tickets/x", nil)
}
~~~

<!-- run: set -o pipefail && go mod tidy && go vet ./... && . ./.lab.env && go test ./... | grep -v 'no test files' -->

~~~bash
go mod tidy
go vet ./...
. ./.lab.env
go test ./... | grep -v 'no test files'
~~~

~~~text
$ go mod tidy
$ go vet ./...
$ . ./.lab.env
$ go test ./... | grep -v 'no test files'
ok  	desk/internal/desk	1.593s
ok  	desk/internal/password	(cached)
ok  	desk/internal/web	1.604s
~~~

`TestLoginAndLogout` keeps a copy of the cookie and tries it after the logout. Many applications only delete the cookie in the browser. Then a stolen one works for two more weeks.

### Step 6. Knock on the door

<!-- run: . ./.lab.env && go build -o bin/desk ./cmd/desk && echo 'a printer on fire' | bin/desk password agent1@desk.test && { bin/desk 2> run/desk.log & } && sleep 1 && ask() { curl -s -b run/agent -c run/agent -w ' %{http_code} %{time_total}s\n' "$@"; } && ask localhost:8090/api/me | tr -d '\n'; echo && ask -d '{"email": "agent1@desk.test", "password": "a printer on fire"}' localhost:8090/api/session | tr -d '\n'; echo && ask localhost:8090/api/me | tr -d '\n'; echo && ask -d '{"email": "agent1@desk.test", "password": "is it this one?"}' localhost:8090/api/session | tr -d '\n'; echo && ask -d '{"email": "nobody@desk.test", "password": "is it this one?"}' localhost:8090/api/session | tr -d '\n'; echo && ask -H 'Sec-Fetch-Site: cross-site' -d '{"body": "I am a page of somebody else"}' localhost:8090/api/tickets/77/comments | tr -d '\n'; echo && ops/lab.sh sql -c "SELECT left(password_hash, 40) AS hash, left(encode(token_hash, 'hex'), 16) AS token FROM people JOIN sessions ON person_id = id" && kill $! -->

~~~bash
. ./.lab.env
go build -o bin/desk ./cmd/desk
echo 'a printer on fire' | bin/desk password agent1@desk.test
bin/desk 2> run/desk.log &
sleep 1
ask() { curl -s -b run/agent -c run/agent -w ' %{http_code} %{time_total}s\n' "$@"; }
ask localhost:8090/api/me | tr -d '\n'; echo
ask -d '{"email": "agent1@desk.test", "password": "a printer on fire"}' localhost:8090/api/session | tr -d '\n'; echo
ask localhost:8090/api/me | tr -d '\n'; echo
ask -d '{"email": "agent1@desk.test", "password": "is it this one?"}' localhost:8090/api/session | tr -d '\n'; echo
ask -d '{"email": "nobody@desk.test", "password": "is it this one?"}' localhost:8090/api/session | tr -d '\n'; echo
ask -H 'Sec-Fetch-Site: cross-site' -d '{"body": "I am a page of somebody else"}' localhost:8090/api/tickets/77/comments | tr -d '\n'; echo
ops/lab.sh sql -c "SELECT left(password_hash, 40) AS hash, left(encode(token_hash, 'hex'), 16) AS token FROM people JOIN sessions ON person_id = id"
kill $!
~~~

~~~text
$ . ./.lab.env
$ go build -o bin/desk ./cmd/desk
$ echo 'a printer on fire' | bin/desk password agent1@desk.test
$ bin/desk 2> run/desk.log &
$ sleep 1
$ ask() { curl -s -b run/agent -c run/agent -w ' %{http_code} %{time_total}s\n' "$@"; }
$ ask localhost:8090/api/me | tr -d '\n'; echo
{"error":"please log in"} 401 0.000941s
$ ask -d '{"email": "agent1@desk.test", "password": "a printer on fire"}' localhost:8090/api/session | tr -d '\n'; echo
{"ok":true} 201 0.057645s
$ ask localhost:8090/api/me | tr -d '\n'; echo
{"id":1,"email":"agent1@desk.test","name":"Agent 1","role":"agent"} 200 0.002792s
$ ask -d '{"email": "agent1@desk.test", "password": "is it this one?"}' localhost:8090/api/session | tr -d '\n'; echo
{"error":"wrong address or password"} 401 0.027400s
$ ask -d '{"email": "nobody@desk.test", "password": "is it this one?"}' localhost:8090/api/session | tr -d '\n'; echo
{"error":"wrong address or password"} 401 0.028282s
$ ask -H 'Sec-Fetch-Site: cross-site' -d '{"body": "I am a page of somebody else"}' localhost:8090/api/tickets/77/comments | tr -d '\n'; echo
cross-origin request detected from Sec-Fetch-Site header 403 0.000731s
$ ops/lab.sh sql -c "SELECT left(password_hash, 40) AS hash, left(encode(token_hash, 'hex'), 16) AS token FROM people JOIN sessions ON person_id = id"
                   hash                   |      token
------------------------------------------+------------------
 $argon2id$v=19$m=19456,t=2,p=1$pj8Z+68ZI | 9499593c30e37f68
(1 row)

$ kill $!
~~~

A wrong password and somebody who doesn't exist: the same words, after about the same time.

## Break it

What if a thousand people log in at once, or one person with a script does? Try it without the limit. This test starts 200 hashes and watches the memory:

<!-- file: run/flood/flood_test.go -->
~~~go
package flood

import (
	"runtime"
	"sync"
	"testing"
	"time"

	"desk/internal/password"

	"golang.org/x/crypto/argon2"
)

func most(work func()) (mib uint64, took time.Duration) {
	stop, stopped := make(chan bool), make(chan bool)
	go func() {
		defer close(stopped)
		for {
			var m runtime.MemStats
			runtime.ReadMemStats(&m)
			mib = max(mib, m.HeapInuse>>20)
			select {
			case <-stop:
				return
			case <-time.After(5 * time.Millisecond):
			}
		}
	}()
	start := time.Now()
	var all sync.WaitGroup
	for range 200 {
		all.Go(work)
	}
	all.Wait()
	took = time.Since(start)
	close(stop)
	<-stopped
	return mib, took
}

func TestFlood(t *testing.T) {
	mib, took := most(func() { argon2.IDKey([]byte("a printer on fire"), []byte("salt salt salt!!"), 2, 19*1024, 1, 32) })
	t.Logf("all at once:    %5d MiB, %s", mib, took.Round(time.Millisecond))
	runtime.GC()
	mib, took = most(func() { _, _ = password.Hash(t.Context(), "a printer on fire") })
	t.Logf("four at a time: %5d MiB, %s", mib, took.Round(time.Millisecond))
}
~~~

<!-- run: set -o pipefail && go test -v ./run/flood | grep MiB && rm -r run/flood -->

~~~bash
go test -v ./run/flood | grep MiB
rm -r run/flood
~~~

~~~text
$ go test -v ./run/flood | grep MiB
    flood_test.go:43: all at once:     2775 MiB, 5.088s
    flood_test.go:46: four at a time:   153 MiB, 4.396s
$ rm -r run/flood
~~~

Without the limit, 200 logins take several gigabytes. On a server with 2 GB, the kernel kills your program, and every customer is out. And it takes nobody a password: a wrong one costs just as much. With the limit it takes a little longer, and the memory stays small.

**Whenever a request makes you do something expensive, ask who may ask for it, and how often at once.**

### What this doesn't do

- **Anybody can lock Ada out** by guessing ten times on her address. Real systems count by address *and* by network, and let devices through that have logged in before.
- **The guard lives in this program's memory.** With two servers, there are twenty tries. After a restart, there are ten new ones.
- **`Register` says "taken".** So you can still find out who has an account. The way out needs mail: always say "look into your mailbox", and write there what's true.
- **There's no second factor.** You've built passkeys in the Security track, or you will. For agents, who can read everything, they should be the rule.

## Check it

1. Why does the database have the token's SHA-256, although you've just read that a fast hash is bad for passwords?
2. `take` counts before the password is checked. Change it so that it counts only wrong ones, afterwards. Which test fails, and how would an attacker use it?
3. A page at `evil.test` has a form that sends a comment to your help desk. Ada is logged in and clicks on it. Which two things stop it?

<details><summary>Answers</summary>

1. People choose passwords, so they can be guessed, and each guess has to be slow. The token has 130 random bits. Nobody guesses that, however fast they are. And it's checked with every single request, so a slow hash would cost you 20 ms and 19 MiB each time.
2. `TestGuessingStops`: thirty guesses at the same time are all let through, because none of them has failed yet when the others ask. An attacker sends a thousand at once.
3. The cookie has `SameSite=Lax`, so the browser sends the form without it, and she's nobody. And `Sec-Fetch-Site` says `cross-site`, so it's refused before anybody looks at the cookie.

</details>

**Explain it:** Why is a slow hash good for you, and where does it hurt you? Why does the server answer in the same way for a wrong password and an unknown address? What does each word of the cookie do?

**Read.** OWASP's [Password Storage Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Password_Storage_Cheat_Sheet.html). Find the numbers that this lesson uses, and the others that they consider as good. What do you trade when you take less memory?
