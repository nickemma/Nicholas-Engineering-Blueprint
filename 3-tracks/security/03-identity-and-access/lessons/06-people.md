# 06 People

## The problem

Ada is careful. Her password is long, and she has an app that shows six new digits every 30 seconds. Then a message comes: "your invoice was refused". The link leads to a page that looks like yours. She types her password, and then the six digits. The page passes both on to your real page, in the same second. You see the right password and the right digits, and you let the attacker in.

Ada hasn't been stupid. She was asked to compare two addresses, letter by letter, on a Monday morning. That's a job for a computer.

## The mental model

- **A secret that a person can type can be typed into the wrong page.** That's true for passwords, for six digits, and for a code in a text message.
- **A passkey is a private key that never leaves the device.** Your site keeps the public half. There's nothing to steal from you.
- **The browser writes down where it is, and the device signs that.** On the wrong page, the signature says so. Nobody has to compare anything.
- **Each signature is for one question.** You send a random *challenge*, and it works once.
- **After the login, there's a session.** From then on, the browser only shows a cookie. The best lock doesn't help if the cookie is lying around.

## The pattern

Ask with a fresh challenge. Check every field that the device has signed. Then give out a session that's short, that can be ended, and that isn't enough for the dangerous things.

## Build it

### Step 1. What has been signed

<!-- file: internal/passkey/passkey.go -->
~~~go
// Package passkey checks what a passkey signs. It knows one kind of key, ES256, and asks for no attestation.
package passkey

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
)

// Site is who we are. The browser writes the origin into what's signed, and the page can't change that.
type Site struct{ Origin, ID string } // "https://desk.example", "desk.example"

const (
	present  = 1 << 0 // somebody has touched it
	verified = 1 << 2 // and has shown that it's them, by a finger or a PIN
)

type client struct {
	Type        string `json:"type"`
	Challenge   string `json:"challenge"`
	Origin      string `json:"origin"`
	CrossOrigin bool   `json:"crossOrigin"`
}

func (s Site) client(text []byte, kind string, challenge []byte) error {
	var c client
	if err := json.Unmarshal(text, &c); err != nil {
		return err
	}
	got, err := base64.RawURLEncoding.DecodeString(c.Challenge)
	switch {
	case err != nil:
		return err
	case c.Type != kind:
		return fmt.Errorf("signed for %q, not for %q", c.Type, kind)
	case len(challenge) < 16 || subtle.ConstantTimeCompare(got, challenge) != 1:
		return errors.New("not our challenge")
	case c.Origin != s.Origin || c.CrossOrigin:
		return fmt.Errorf("signed on %q", c.Origin)
	}
	return nil
}

// data checks the fixed part of the authenticator's data: whose key it is, who was there, and how often it has signed.
func (s Site) data(data []byte) (count uint32, err error) {
	if len(data) < 37 {
		return 0, errors.New("too short")
	}
	id := sha256.Sum256([]byte(s.ID))
	switch {
	case !bytes.Equal(data[:32], id[:]):
		return 0, errors.New("a key for another site")
	case data[32]&present == 0:
		return 0, errors.New("nobody was there")
	case data[32]&verified == 0:
		return 0, errors.New("somebody was there, but who?")
	}
	return binary.BigEndian.Uint32(data[33:37]), nil
}

// Key is what we keep about a passkey. Nothing in it is secret.
type Key struct {
	ID     []byte `json:"id"`
	Public []byte `json:"public"` // as the browser's getPublicKey gives it
	Count  uint32 `json:"count"`
}

type Registration struct {
	ID                []byte `json:"id"`
	Public            []byte `json:"public"`
	ClientData        []byte `json:"clientData"`
	AuthenticatorData []byte `json:"authenticatorData"`
}

type Login struct {
	ID                []byte `json:"id"`
	ClientData        []byte `json:"clientData"`
	AuthenticatorData []byte `json:"authenticatorData"`
	Signature         []byte `json:"signature"`
}

// Register believes the page about the key itself: without attestation, nobody has signed it.
// That's all right, because only somebody who's logged in may add a key, and only to their own account.
func (s Site) Register(r Registration, challenge []byte) (Key, error) {
	if err := s.client(r.ClientData, "webauthn.create", challenge); err != nil {
		return Key{}, err
	}
	count, err := s.data(r.AuthenticatorData)
	if err != nil {
		return Key{}, err
	}
	// After the fixed part: 16 bytes for the model, 2 for the length of the ID, and the ID.
	if d := r.AuthenticatorData; len(d) < 55 || !bytes.HasPrefix(d[55:], r.ID) || int(binary.BigEndian.Uint16(d[53:])) != len(r.ID) {
		return Key{}, errors.New("two different IDs")
	}
	if _, err := public(r.Public); err != nil {
		return Key{}, err
	}
	if len(r.ID) < 16 || len(r.ID) > 1023 {
		return Key{}, errors.New("a strange ID")
	}
	return Key{ID: r.ID, Public: r.Public, Count: count}, nil
}

func public(der []byte) (*ecdsa.PublicKey, error) {
	any, err := x509.ParsePKIXPublicKey(der)
	if err != nil {
		return nil, err
	}
	key, ok := any.(*ecdsa.PublicKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, errors.New("not an ES256 key")
	}
	_, err = key.ECDH() // is the point on the curve?
	return key, err
}

// Check returns the key with its new count.
func (s Site) Check(l Login, k Key, challenge []byte) (Key, error) {
	if !bytes.Equal(l.ID, k.ID) {
		return k, errors.New("another key")
	}
	if err := s.client(l.ClientData, "webauthn.get", challenge); err != nil {
		return k, err
	}
	count, err := s.data(l.AuthenticatorData)
	if err != nil {
		return k, err
	}
	key, err := public(k.Public)
	if err != nil {
		return k, err
	}
	text := sha256.Sum256(l.ClientData)
	signed := sha256.Sum256(append(bytes.Clone(l.AuthenticatorData), text[:]...))
	if !ecdsa.VerifyASN1(key, signed[:], l.Signature) {
		return k, errors.New("a wrong signature")
	}
	if (count != 0 || k.Count != 0) && count <= k.Count {
		return k, errors.New("the count goes backwards: there may be a copy of this key")
	}
	k.Count = count
	return k, nil
}
~~~

There are about ten checks, and each one stands for an attack. In real life, you'd use a library for this, and you should. But now you know what it has to do, and you can read its settings. Two of the ten are worth a closer look:

- **The origin.** This single line is what stops the phisher. If it's missing, a passkey is a very expensive password.
- **The count.** A device that's been copied signs with an old count one day. Many passkeys are kept in sync between devices, and those always say 0. Then there's nothing to compare.

### Step 2. A device made of software

You can't press a finger on a test. So here's a passkey for tests, together with the part that a browser does:

<!-- file: internal/passkey/soft/soft.go -->
~~~go
// Package soft is a passkey made of software, for tests. It does what a phone or a security key does, and what a browser adds.
package soft

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"

	"keys/internal/passkey"
)

type Device struct {
	ID    []byte
	Site  string // the site that the key was made for
	Count uint32
	Flags byte
	key   *ecdsa.PrivateKey
}

func New(site string) *Device {
	d := &Device{ID: make([]byte, 32), Site: site, Flags: 1 | 4}
	rand.Read(d.ID)
	var err error
	if d.key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader); err != nil {
		panic(err)
	}
	return d
}

// Client is what the browser writes. No page can choose its origin.
func Client(kind string, challenge []byte, origin string) []byte {
	text, err := json.Marshal(map[string]any{"type": kind, "challenge": base64.RawURLEncoding.EncodeToString(challenge), "origin": origin, "crossOrigin": false})
	if err != nil {
		panic(err)
	}
	return text
}

func (d *Device) data() []byte {
	id := sha256.Sum256([]byte(d.Site))
	return binary.BigEndian.AppendUint32(append(id[:], d.Flags), d.Count)
}

func (d *Device) Register(challenge []byte, origin string) passkey.Registration {
	public, err := x509.MarshalPKIXPublicKey(&d.key.PublicKey)
	if err != nil {
		panic(err)
	}
	data := append(d.data(), make([]byte, 16)...)
	data = append(binary.BigEndian.AppendUint16(data, uint16(len(d.ID))), d.ID...)
	return passkey.Registration{ID: d.ID, Public: public, ClientData: Client("webauthn.create", challenge, origin), AuthenticatorData: data}
}

func (d *Device) Login(challenge []byte, origin string) passkey.Login {
	return d.Sign(Client("webauthn.get", challenge, origin))
}

func (d *Device) Sign(client []byte) passkey.Login {
	d.Count++
	data := d.data()
	text := sha256.Sum256(client)
	hash := sha256.Sum256(append(data[:len(data):len(data)], text[:]...))
	signature, err := ecdsa.SignASN1(rand.Reader, d.key, hash[:])
	if err != nil {
		panic(err)
	}
	return passkey.Login{ID: d.ID, ClientData: client, AuthenticatorData: data, Signature: signature}
}
~~~

<!-- file: internal/passkey/passkey_test.go -->
~~~go
package passkey_test

import (
	"crypto/rand"
	"strings"
	"testing"

	"keys/internal/passkey"
	"keys/internal/passkey/soft"
)

var site = passkey.Site{Origin: "https://desk.example", ID: "desk.example"}

func challenge() []byte { return []byte(rand.Text()) }

func TestWrongLogins(t *testing.T) {
	ours := challenge()
	for name, c := range map[string]struct {
		do   func(d *soft.Device) passkey.Login
		want string // a part of the reason
	}{
		"a good one":           {func(d *soft.Device) passkey.Login { return d.Login(ours, site.Origin) }, ""},
		"an old challenge":     {func(d *soft.Device) passkey.Login { return d.Login(challenge(), site.Origin) }, "not our challenge"},
		"through a phisher":    {func(d *soft.Device) passkey.Login { return d.Login(ours, "https://desk-example.login") }, "signed on"},
		"without encryption":   {func(d *soft.Device) passkey.Login { return d.Login(ours, "http://desk.example") }, "signed on"},
		"a longer name":        {func(d *soft.Device) passkey.Login { return d.Login(ours, "https://desk.example.evil.example") }, "signed on"},
		"a registration":       {func(d *soft.Device) passkey.Login { return d.Sign(soft.Client("webauthn.create", ours, site.Origin)) }, "signed for"},
		"for another site":     {func(d *soft.Device) passkey.Login { d.Site = "other.example"; return d.Login(ours, site.Origin) }, "another site"},
		"nobody touched it":    {func(d *soft.Device) passkey.Login { d.Flags = 4; return d.Login(ours, site.Origin) }, "nobody was there"},
		"no finger and no PIN": {func(d *soft.Device) passkey.Login { d.Flags = 1; return d.Login(ours, site.Origin) }, "but who"},
		"a copy of the key":    {func(d *soft.Device) passkey.Login { d.Count = 3; return d.Login(ours, site.Origin) }, "backwards"},
		"somebody else's device": {func(d *soft.Device) passkey.Login {
			l := soft.New(site.ID).Login(ours, site.Origin)
			l.ID = d.ID
			return l
		}, "wrong signature"},
		"another ID": {func(d *soft.Device) passkey.Login { l := d.Login(ours, site.Origin); l.ID = challenge(); return l }, "another key"},
		"cut off": {func(d *soft.Device) passkey.Login {
			l := d.Login(ours, site.Origin)
			l.AuthenticatorData = l.AuthenticatorData[:36]
			return l
		}, "too short"},
		"in somebody's frame": {func(d *soft.Device) passkey.Login {
			text := soft.Client("webauthn.get", ours, site.Origin)
			return d.Sign([]byte(strings.Replace(string(text), `"crossOrigin":false`, `"crossOrigin":true`, 1)))
		}, "signed on"},
		"changed after signing": {func(d *soft.Device) passkey.Login {
			d.Flags = 1
			l := d.Login(ours, site.Origin)
			l.AuthenticatorData[32] |= 4
			return l
		}, "wrong signature"},
	} {
		t.Run(name, func(t *testing.T) {
			d := soft.New(site.ID)
			first := challenge()
			key, err := site.Register(d.Register(first, site.Origin), first)
			if err != nil {
				t.Fatal(err)
			}
			key.Count, d.Count = 7, 7
			after, err := site.Check(c.do(d), key, ours)
			switch {
			case c.want == "" && (err != nil || after.Count != 8):
				t.Error(after.Count, err)
			case c.want != "" && err == nil:
				t.Error("it got in")
			case c.want != "" && !strings.Contains(err.Error(), c.want):
				t.Errorf("refused, but not for %q: %v", c.want, err)
			}
		})
	}
}

func TestNobodyHasAsked(t *testing.T) {
	d := soft.New(site.ID)
	first := challenge()
	key, err := site.Register(d.Register(first, site.Origin), first)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := site.Check(d.Login(nil, site.Origin), key, nil); err == nil {
		t.Error("we've lost our challenge, and an empty one gets in")
	}
}

func TestWrongRegistrations(t *testing.T) {
	ours := challenge()
	other := soft.New(site.ID)
	for name, c := range map[string]struct {
		do   func(d *soft.Device) passkey.Registration
		want string
	}{
		"an old challenge":  {func(d *soft.Device) passkey.Registration { return d.Register(challenge(), site.Origin) }, "not our challenge"},
		"through a phisher": {func(d *soft.Device) passkey.Registration { return d.Register(ours, "https://evil.example") }, "signed on"},
		"another ID": {func(d *soft.Device) passkey.Registration {
			r := d.Register(ours, site.Origin)
			r.ID = other.ID
			return r
		}, "two different IDs"},
		"no key at all": {func(d *soft.Device) passkey.Registration {
			r := d.Register(ours, site.Origin)
			r.Public = nil
			return r
		}, "asn1"},
		"cut off": {func(d *soft.Device) passkey.Registration {
			r := d.Register(ours, site.Origin)
			r.AuthenticatorData = r.AuthenticatorData[:54]
			return r
		}, "two different IDs"},
	} {
		if _, err := site.Register(c.do(soft.New(site.ID)), ours); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%s: %v", name, err)
		}
	}
}
~~~

You know the shape from lesson 04: each wrong login has to be refused *for its own reason*. When this lesson was written, the checks were taken out one at a time. Four times, all tests stayed green. Each of the four has a line in this table now.

<!-- run: set -o pipefail && go vet ./internal/... && go test -count=1 -v -run WrongLogins ./internal/passkey | grep -c -- '--- PASS: TestWrongLogins/' -->

~~~bash
go vet ./internal/... && go test -count=1 -v -run WrongLogins ./internal/passkey | grep -c -- '--- PASS: TestWrongLogins/'
~~~

~~~text
$ go vet ./internal/... && go test -count=1 -v -run WrongLogins ./internal/passkey | grep -c -- '--- PASS: TestWrongLogins/'
15
~~~

### Step 3. A session

<!-- file: internal/session/session.go -->
~~~go
// Package session remembers who has logged in, from which browser, and how long ago they proved it.
package session

import (
	"crypto/rand"
	"crypto/sha256"
	"net/http"
	"sync"
	"time"
)

const (
	Idle  = 30 * time.Minute // nobody has done anything
	Whole = 12 * time.Hour   // however busy they are
	Fresh = 5 * time.Minute  // for what can't be undone
)

// Browsers take a cookie with __Host- only over HTTPS (or from localhost), only from this very host, and for all paths.
const cookie = "__Host-session"

type Session struct {
	Who    string
	Began  time.Time
	Used   time.Time
	Proved time.Time // the last time with the passkey
}

type Store struct {
	Now func() time.Time
	mu  sync.Mutex
	all map[[32]byte]*Session // by the hash of the token, so that a copy of this memory lets nobody in
}

func New() *Store { return &Store{Now: time.Now, all: map[[32]byte]*Session{}} }

// Start always makes a new token. A token from before the login may be known to somebody else.
func (s *Store) Start(w http.ResponseWriter, r *http.Request, who string) {
	s.End(w, r)
	token, now := rand.Text()+rand.Text(), s.Now()
	s.mu.Lock()
	s.all[sha256.Sum256([]byte(token))] = &Session{Who: who, Began: now, Used: now, Proved: now}
	s.mu.Unlock()
	http.SetCookie(w, &http.Cookie{Name: cookie, Value: token, Path: "/", Secure: true, HttpOnly: true, SameSite: http.SameSiteLaxMode})
}

func (s *Store) Get(r *http.Request) (Session, bool) {
	c, err := r.Cookie(cookie)
	if err != nil {
		return Session{}, false
	}
	id := sha256.Sum256([]byte(c.Value))
	s.mu.Lock()
	defer s.mu.Unlock()
	x, ok := s.all[id]
	if !ok {
		return Session{}, false
	}
	now := s.Now()
	if now.Sub(x.Used) > Idle || now.Sub(x.Began) > Whole {
		delete(s.all, id)
		return Session{}, false
	}
	x.Used = now
	return *x, true
}

func (s *Store) End(w http.ResponseWriter, r *http.Request) {
	if c, err := r.Cookie(cookie); err == nil {
		s.mu.Lock()
		delete(s.all, sha256.Sum256([]byte(c.Value)))
		s.mu.Unlock()
	}
	http.SetCookie(w, &http.Cookie{Name: cookie, Path: "/", Secure: true, HttpOnly: true, MaxAge: -1})
}

// EndAll throws somebody out everywhere, and says out of how many browsers.
func (s *Store) EndAll(who string) (n int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, x := range s.all {
		if x.Who == who {
			delete(s.all, id)
			n++
		}
	}
	return n
}
~~~

<!-- file: internal/session/session_test.go -->
~~~go
package session

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// login returns a request from a browser that has just logged in.
func login(s *Store, before *http.Request, who string) *http.Request {
	w := httptest.NewRecorder()
	s.Start(w, before, who)
	r := httptest.NewRequest("GET", "/", nil)
	for _, c := range w.Result().Cookies() {
		if c.MaxAge >= 0 {
			r.AddCookie(c)
		}
	}
	return r
}

func TestSessionsEnd(t *testing.T) {
	now := time.Now()
	s := New()
	s.Now = func() time.Time { return now }
	nobody := httptest.NewRequest("GET", "/", nil)
	works := func(r *http.Request) bool { _, ok := s.Get(r); return ok }

	r := login(s, nobody, "ada")
	now = now.Add(Idle - time.Second)
	if !works(r) {
		t.Error("ended too early")
	}
	now = now.Add(Idle + time.Second)
	if works(r) {
		t.Error("nobody was there, and it still works")
	}

	r = login(s, nobody, "ada")
	for began := now; now.Sub(began) <= Whole; now = now.Add(Idle / 2) {
		if !works(r) {
			t.Fatal("ended too early")
		}
	}
	if works(r) {
		t.Error("whoever stays busy stays for ever")
	}

	one, two, bob := login(s, nobody, "ada"), login(s, nobody, "ada"), login(s, nobody, "bob")
	if n := s.EndAll("ada"); n != 2 || works(one) || works(two) || !works(bob) {
		t.Error("the wrong ones are out")
	}
}

func TestALoginMakesANewToken(t *testing.T) {
	s := New()
	planted := httptest.NewRequest("GET", "/", nil)
	planted.AddCookie(&http.Cookie{Name: cookie, Value: "KNOWN-TO-SOMEBODY-ELSE"})
	login(s, planted, "ada")
	if _, ok := s.Get(planted); ok {
		t.Error("somebody has planted a token, and now it's Ada's")
	}
	first := login(s, httptest.NewRequest("GET", "/", nil), "ada")
	login(s, first, "ada")
	if _, ok := s.Get(first); ok {
		t.Error("the token from before the login still works")
	}
}

func TestTheCookieIsClosed(t *testing.T) {
	w := httptest.NewRecorder()
	New().Start(w, httptest.NewRequest("GET", "/", nil), "ada")
	c := w.Result().Cookies()[1]
	if c.Name != "__Host-session" || !c.Secure || !c.HttpOnly || c.SameSite != http.SameSiteLaxMode || c.Path != "/" || c.Domain != "" || len(c.Value) < 26 {
		t.Errorf("%+v", c)
	}
}
~~~

`HttpOnly` keeps scripts away from the cookie. `Secure` keeps it off unencrypted lines. `__Host-` makes the browser refuse it if a neighbour like `blog.desk.example` wants to set it. And there are two clocks: one for "nobody's there any more", and one for "it's been long enough".

### Step 4. The door

<!-- file: cmd/door/main.go -->
~~~go
// door lets people in with a passkey. Everything is in memory: it's a door for a lab.
package main

import (
	"crypto/rand"
	_ "embed"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"net/http"
	"sync"
	"time"

	"keys/internal/passkey"
	"keys/internal/session"
)

//go:embed page.html
var page []byte

type waiting struct {
	who   string // for whom a new key is, or nobody for a login
	until time.Time
}

type door struct {
	site     passkey.Site
	sessions *session.Store
	mu       sync.Mutex
	invited  map[string]string // a word that works once -> who it's for
	asked    map[string]waiting
	keys     map[string]passkey.Key
	owner    map[string]string
}

func open(site passkey.Site) *door {
	return &door{site: site, sessions: session.New(), invited: map[string]string{}, asked: map[string]waiting{}, keys: map[string]passkey.Key{}, owner: map[string]string{}}
}

func (d *door) invite(who string) string {
	word := rand.Text()
	d.mu.Lock()
	defer d.mu.Unlock()
	d.invited[word] = who
	return word
}

// ask makes a challenge. It works once, for two minutes, and only for what it was made for.
func (d *door) ask(who string) []byte {
	challenge := []byte(rand.Text())
	d.mu.Lock()
	defer d.mu.Unlock()
	for c, w := range d.asked {
		if time.Now().After(w.until) {
			delete(d.asked, c)
		}
	}
	d.asked[string(challenge)] = waiting{who, time.Now().Add(2 * time.Minute)}
	return challenge
}

// answered finds the challenge that an answer belongs to, and uses it up, whether the answer is right or not.
func (d *door) answered(clientData []byte) (challenge []byte, who string, err error) {
	var c struct{ Challenge string }
	if err := json.Unmarshal(clientData, &c); err != nil {
		return nil, "", err
	}
	if challenge, err = base64.RawURLEncoding.DecodeString(c.Challenge); err != nil {
		return nil, "", err
	}
	w, ok := d.asked[string(challenge)]
	delete(d.asked, string(challenge))
	if !ok || time.Now().After(w.until) {
		return nil, "", errors.New("nobody has asked this")
	}
	return challenge, w.who, nil
}

func (d *door) beginKey(w http.ResponseWriter, r *http.Request) error {
	d.mu.Lock()
	word := r.FormValue("invitation")
	who, ok := d.invited[word]
	delete(d.invited, word)
	d.mu.Unlock()
	if s, in := d.sessions.Get(r); !ok && in && time.Since(s.Proved) < session.Fresh {
		who, ok = s.Who, true // another key for somebody who's in, and has just proved it
	}
	if !ok {
		return errors.New("neither an invitation nor a fresh login")
	}
	return json.NewEncoder(w).Encode(map[string]any{"who": who, "site": d.site.ID, "challenge": d.ask(who)})
}

func (d *door) finishKey(w http.ResponseWriter, r *http.Request) error {
	var answer passkey.Registration
	if err := json.NewDecoder(r.Body).Decode(&answer); err != nil {
		return err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	challenge, who, err := d.answered(answer.ClientData)
	if err != nil {
		return err
	}
	if who == "" {
		return errors.New("this was asked for a login")
	}
	key, err := d.site.Register(answer, challenge)
	if err != nil {
		return err
	}
	if _, taken := d.keys[string(key.ID)]; taken {
		return errors.New("we know this key already")
	}
	d.keys[string(key.ID)], d.owner[string(key.ID)] = key, who
	d.sessions.Start(w, r, who)
	return nil
}

func (d *door) beginLogin(w http.ResponseWriter, r *http.Request) error {
	return json.NewEncoder(w).Encode(map[string]any{"site": d.site.ID, "challenge": d.ask("")})
}

func (d *door) finishLogin(w http.ResponseWriter, r *http.Request) error {
	var answer passkey.Login
	if err := json.NewDecoder(r.Body).Decode(&answer); err != nil {
		return err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	challenge, who, err := d.answered(answer.ClientData)
	if err != nil {
		return err
	}
	if who != "" {
		return errors.New("this was asked for a new key")
	}
	key, ok := d.keys[string(answer.ID)]
	if !ok {
		return errors.New("we don't know this key")
	}
	if key, err = d.site.Check(answer, key, challenge); err != nil {
		return err
	}
	d.keys[string(key.ID)] = key
	d.sessions.Start(w, r, d.owner[string(key.ID)])
	return nil
}

func (d *door) handler() http.Handler {
	mux := http.NewServeMux()
	try := func(f func(http.ResponseWriter, *http.Request) error) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			r.Body = http.MaxBytesReader(w, r.Body, 64<<10)
			if err := f(w, r); err != nil {
				log.Printf("%s: %v", r.URL.Path, err)
				http.Error(w, "no", http.StatusForbidden) // the reason is for our log
			}
		}
	}
	mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; frame-ancestors 'none'")
		w.Write(page)
	})
	mux.HandleFunc("POST /key/begin", try(d.beginKey))
	mux.HandleFunc("POST /key/finish", try(d.finishKey))
	mux.HandleFunc("POST /login/begin", try(d.beginLogin))
	mux.HandleFunc("POST /login/finish", try(d.finishLogin))

	in := func(fresh bool, f func(http.ResponseWriter, *http.Request, session.Session)) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			s, ok := d.sessions.Get(r)
			switch {
			case !ok:
				http.Error(w, "log in first", http.StatusUnauthorized)
			case fresh && time.Since(s.Proved) > session.Fresh:
				http.Error(w, "show your passkey again", http.StatusForbidden)
			default:
				f(w, r, s)
			}
		}
	}
	mux.HandleFunc("GET /me", in(false, func(w http.ResponseWriter, r *http.Request, s session.Session) { fmt.Fprintln(w, s.Who) }))
	mux.HandleFunc("POST /invoices/delete", in(true, func(w http.ResponseWriter, r *http.Request, s session.Session) { fmt.Fprintln(w, "deleted, by", s.Who) }))
	mux.HandleFunc("POST /logout", in(false, func(w http.ResponseWriter, r *http.Request, s session.Session) { d.sessions.End(w, r) }))
	mux.HandleFunc("POST /logout/everywhere", in(false, func(w http.ResponseWriter, r *http.Request, s session.Session) {
		fmt.Fprintln(w, "ended", d.sessions.EndAll(s.Who))
	}))
	return http.NewCrossOriginProtection().Handler(mux) // no other site can send a POST in Ada's name
}

func main() {
	who := flag.String("invite", "ada", "who gets the first invitation")
	flag.Parse()
	d := open(passkey.Site{Origin: "http://localhost:9400", ID: "localhost"})
	fmt.Printf("http://localhost:9400/#%s is for %s, and works once\n", d.invite(*who), *who)
	log.Fatal(http.ListenAndServe("127.0.0.1:9400", d.handler()))
}
~~~

<!-- file: cmd/door/page.html -->
~~~html
<!doctype html>
<html lang="en">
<meta charset="utf-8">
<title>The door</title>
<h1>The door</h1>
<button id="key">Make a passkey</button>
<button id="login">Log in</button>
<button id="delete">Delete the invoices</button>
<button id="everywhere">Log me out everywhere</button>
<p id="said" role="status"></p>
<script>
const to64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)));
const from64 = text => Uint8Array.from(atob(text), c => c.charCodeAt(0));

async function post(path, body) {
  const answer = await fetch(path, {method: "POST", body: body && JSON.stringify(body)});
  const text = await answer.text();
  if (!answer.ok) throw new Error(`${answer.status}: ${text.trim()}`);
  return text;
}

async function makeKey() {
  const ask = JSON.parse(await post("/key/begin?invitation=" + location.hash.slice(1)));
  const made = await navigator.credentials.create({publicKey: {
    rp: {id: ask.site, name: "The door"},
    user: {id: new TextEncoder().encode(ask.who), name: ask.who, displayName: ask.who},
    challenge: from64(ask.challenge),
    pubKeyCredParams: [{type: "public-key", alg: -7}],
    authenticatorSelection: {residentKey: "required", userVerification: "required"},
  }});
  await post("/key/finish", {
    id: to64(made.rawId), public: to64(made.response.getPublicKey()),
    clientData: to64(made.response.clientDataJSON), authenticatorData: to64(made.response.getAuthenticatorData()),
  });
}

async function logIn() {
  const ask = JSON.parse(await post("/login/begin"));
  const got = await navigator.credentials.get({publicKey: {rpId: ask.site, challenge: from64(ask.challenge), userVerification: "required"}});
  await post("/login/finish", {
    id: to64(got.rawId), clientData: to64(got.response.clientDataJSON),
    authenticatorData: to64(got.response.authenticatorData), signature: to64(got.response.signature),
  });
}

const said = document.getElementById("said");
const on = (id, act) => document.getElementById(id).addEventListener("click", async () => {
  try {
    const text = await act();
    const me = await fetch("/me");
    said.textContent = text?.trim() || (me.ok ? "You're " + (await me.text()).trim() + "." : "You're out.");
  } catch (error) {
    said.textContent = "No: " + error.message;
  }
});
on("key", makeKey);
on("login", logIn);
on("delete", () => post("/invoices/delete"));
on("everywhere", () => post("/logout/everywhere"));
</script>
</html>
~~~

<!-- file: cmd/door/main_test.go -->
~~~go
package main

import (
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"keys/internal/passkey"
	"keys/internal/passkey/soft"
	"keys/internal/session"
)

type browser struct {
	t  *testing.T
	at string
	c  *http.Client
}

func (b browser) send(method, path string, body any, headers ...string) (int, string) {
	b.t.Helper()
	var text bytes.Buffer
	if body != nil {
		if err := json.NewEncoder(&text).Encode(body); err != nil {
			b.t.Fatal(err)
		}
	}
	r, err := http.NewRequest(method, b.at+path, &text)
	if err != nil {
		b.t.Fatal(err)
	}
	for i := 0; i < len(headers); i += 2 {
		r.Header.Set(headers[i], headers[i+1])
	}
	answer, err := b.c.Do(r)
	if err != nil {
		b.t.Fatal(err)
	}
	defer answer.Body.Close()
	said, err := io.ReadAll(answer.Body)
	if err != nil {
		b.t.Fatal(err)
	}
	return answer.StatusCode, strings.TrimSpace(string(said))
}

func (b browser) ask(path string) []byte {
	b.t.Helper()
	status, said := b.send("POST", path, nil)
	var ask struct{ Challenge []byte }
	if err := json.Unmarshal([]byte(said), &ask); err != nil || status != 200 {
		b.t.Fatal(status, said, err)
	}
	return ask.Challenge
}

func TestTheDoor(t *testing.T) {
	d := open(passkey.Site{ID: "desk.example"})
	server := httptest.NewTLSServer(d.handler())
	defer server.Close()
	d.site.Origin = server.URL
	fresh := func() browser {
		jar, err := cookiejar.New(nil)
		if err != nil {
			t.Fatal(err)
		}
		return browser{t, server.URL, &http.Client{Jar: jar, Transport: server.Client().Transport}}
	}
	want := func(what string, status, wanted int) {
		t.Helper()
		if status != wanted {
			t.Errorf("%s: %d, not %d", what, status, wanted)
		}
	}
	device := soft.New("desk.example")

	ada := fresh()
	word := d.invite("ada")
	status, _ := ada.send("POST", "/key/finish", device.Register(ada.ask("/key/begin?invitation="+word), d.site.Origin))
	want("an invitation", status, 200)
	status, _ = ada.send("POST", "/key/begin?invitation="+word, nil)
	want("Ada adds another key, and is fresh", status, 200)
	status, _ = fresh().send("POST", "/key/begin?invitation="+word, nil)
	want("the invitation, a second time", status, 403)

	laptop := fresh()
	good := device.Login(laptop.ask("/login/begin"), d.site.Origin)
	status, _ = laptop.send("POST", "/login/finish", good)
	want("a login", status, 200)
	_, who := laptop.send("GET", "/me", nil)
	if who != "ada" {
		t.Errorf("logged in as %q", who)
	}
	status, _ = fresh().send("POST", "/login/finish", good)
	want("the same answer again", status, 403)

	phisher := fresh() // it asks us, passes the challenge to Ada, and passes her answer to us
	status, _ = phisher.send("POST", "/login/finish", device.Login(phisher.ask("/login/begin"), "https://desk-example.login"))
	want("through a phisher", status, 403)
	status, _ = phisher.send("POST", "/login/finish", device.Login([]byte("a challenge that we never made"), d.site.Origin))
	want("a made-up challenge", status, 403)
	status, _ = phisher.send("POST", "/key/finish", soft.New("desk.example").Register(phisher.ask("/login/begin"), d.site.Origin))
	want("a new key with the challenge of a login", status, 403)
	status, _ = phisher.send("POST", "/login/finish", device.Login(ada.ask("/key/begin"), d.site.Origin))
	want("a login with the challenge for a new key", status, 403)

	status, _ = laptop.send("POST", "/invoices/delete", nil, "Sec-Fetch-Site", "cross-site")
	want("another site sends Ada's browser", status, 403)
	status, _ = laptop.send("POST", "/invoices/delete", nil, "Sec-Fetch-Site", "same-origin")
	want("our own page", status, 200)
	d.sessions.Now = func() time.Time { return time.Now().Add(-session.Fresh - time.Second) }
	device.Count++
	old := fresh()
	status, _ = old.send("POST", "/login/finish", device.Login(old.ask("/login/begin"), d.site.Origin))
	want("a login some minutes ago", status, 200)
	status, _ = old.send("GET", "/me", nil)
	want("still in", status, 200)
	status, _ = old.send("POST", "/invoices/delete", nil)
	want("but not for this", status, 403)
	status, _ = old.send("POST", "/key/begin", nil)
	want("nor for a new key", status, 403)

	laptop.send("POST", "/logout/everywhere", nil)
	for name, b := range map[string]browser{"the first browser": ada, "the laptop": laptop, "the old one": old} {
		status, _ = b.send("GET", "/me", nil)
		want(name, status, 401)
	}
}
~~~

<!-- run: go vet ./... && go test -count=1 ./internal/... ./cmd/door && go build -o bin/ ./cmd/door -->

~~~bash
go vet ./... && go test -count=1 ./internal/... ./cmd/door
go build -o bin/ ./cmd/door
~~~

~~~text
$ go vet ./... && go test -count=1 ./internal/... ./cmd/door
ok  	keys/internal/apikey	0.010s
ok  	keys/internal/cluster	0.008s
ok  	keys/internal/logins	0.008s
ok  	keys/internal/passkey	0.013s
?   	keys/internal/passkey/soft	[no test files]
ok  	keys/internal/policy	0.193s
ok  	keys/internal/reach	0.007s
ok  	keys/internal/session	0.007s
ok  	keys/internal/token	0.009s
ok  	keys/cmd/door	0.035s
$ go build -o bin/ ./cmd/door
~~~

Look at the phisher in the test. It does what Ada's attacker did: it gets a real challenge from you, shows it to her, and sends you her answer. The answer is signed by the right device, for the right challenge, and it's of no use.

### Step 5. With your own finger

~~~bash
bin/door
~~~

It prints an address with an invitation. Open it in your browser, on the same machine, and press "Make a passkey". Your computer asks for a finger, a PIN or your phone. If it has nothing like that, Chrome can play one for you: open the developer tools, then "More tools", "WebAuthn", and switch on the virtual environment.

Then try all the buttons. This is what they say in Chrome 152, with a virtual device:

~~~text
Delete the invoices      No: 401: log in first
Make a passkey           You're ada.
Delete the invoices      deleted, by ada
Log me out everywhere    ended 1
Log in                   You're ada.
~~~

You never typed a name. The device knows which key belongs to this site, and your server knows whose it is.

## Break it

Now be the thief again. You can't get past the passkey, so you leave it alone. Some malware on Ada's laptop has copied her cookie. Take it out of your browser's developer tools ("Application", then "Cookies"), and be Ada in another program:

~~~bash
curl -H "Cookie: __Host-session=PASTE-IT-HERE" localhost:9400/me
curl -H "Cookie: __Host-session=PASTE-IT-HERE" -X POST localhost:9400/invoices/delete
~~~

~~~text
ada
deleted, by ada
~~~

There was a protection: `Fresh`. Whoever has logged in more than five minutes ago has to show their passkey again. But the cookie was fresh. And look at `beginKey`: with a fresh cookie, the thief could add *their own* passkey to Ada's account, and come back whenever they like.

**A time isn't a proof.** What you want to know isn't "was Ada here a moment ago?", but "does Ada want *this*?" You have something that answers this question. Let her sign the thing itself:

<!-- edit: cmd/door/main.go -->
~~~go
	who   string // for whom a new key is, or nobody for a login
~~~
~~~go
	who   string // whose answer it has to be, or nobody's name if we don't know yet
	what  string // what the answer means
~~~

<!-- edit: cmd/door/main.go -->
~~~go
func (d *door) ask(who string) []byte {
~~~
~~~go
func (d *door) ask(who, what string) []byte {
~~~

<!-- edit: cmd/door/main.go -->
~~~go
	d.asked[string(challenge)] = waiting{who, time.Now().Add(2 * time.Minute)}
~~~
~~~go
	d.asked[string(challenge)] = waiting{who, what, time.Now().Add(2 * time.Minute)}
~~~

<!-- edit: cmd/door/main.go -->
~~~go
func (d *door) answered(clientData []byte) (challenge []byte, who string, err error) {
~~~
~~~go
func (d *door) answered(clientData []byte, what string) (challenge []byte, who string, err error) {
~~~

<!-- edit: cmd/door/main.go -->
~~~go
	if !ok || time.Now().After(w.until) {
		return nil, "", errors.New("nobody has asked this")
	}
	return challenge, w.who, nil
~~~
~~~go
	if !ok || w.what != what || time.Now().After(w.until) {
		return nil, "", errors.New("nobody has asked this")
	}
	return challenge, w.who, nil
}

// proved reads an answer from the request, and says who has signed that they want this.
func (d *door) proved(r *http.Request, what string) (string, error) {
	var answer passkey.Login
	if err := json.NewDecoder(r.Body).Decode(&answer); err != nil {
		return "", err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	challenge, wanted, err := d.answered(answer.ClientData, what)
	if err != nil {
		return "", err
	}
	key, ok := d.keys[string(answer.ID)]
	if !ok {
		return "", errors.New("we don't know this key")
	}
	if key, err = d.site.Check(answer, key, challenge); err != nil {
		return "", err
	}
	d.keys[string(key.ID)] = key
	who := d.owner[string(key.ID)]
	if wanted != "" && who != wanted {
		return "", fmt.Errorf("%s has signed for %s", who, wanted)
	}
	return who, nil
~~~

<!-- edit: cmd/door/main.go -->
~~~go
	if s, in := d.sessions.Get(r); !ok && in && time.Since(s.Proved) < session.Fresh {
		who, ok = s.Who, true // another key for somebody who's in, and has just proved it
	}
	if !ok {
		return errors.New("neither an invitation nor a fresh login")
	}
	return json.NewEncoder(w).Encode(map[string]any{"who": who, "site": d.site.ID, "challenge": d.ask(who)})
~~~
~~~go
	if !ok { // another key for somebody who has one
		var err error
		if who, err = d.proved(r, "add a key"); err != nil {
			return err
		}
	}
	return json.NewEncoder(w).Encode(map[string]any{"who": who, "site": d.site.ID, "challenge": d.ask(who, "register")})
~~~

<!-- edit: cmd/door/main.go -->
~~~go
	challenge, who, err := d.answered(answer.ClientData)
	if err != nil {
		return err
	}
	if who == "" {
		return errors.New("this was asked for a login")
~~~
~~~go
	challenge, who, err := d.answered(answer.ClientData, "register")
	if err != nil {
		return err
~~~

<!-- edit: cmd/door/main.go -->
~~~go
	return json.NewEncoder(w).Encode(map[string]any{"site": d.site.ID, "challenge": d.ask("")})
}

func (d *door) finishLogin(w http.ResponseWriter, r *http.Request) error {
	var answer passkey.Login
	if err := json.NewDecoder(r.Body).Decode(&answer); err != nil {
		return err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	challenge, who, err := d.answered(answer.ClientData)
	if err != nil {
		return err
	}
	if who != "" {
		return errors.New("this was asked for a new key")
	}
	key, ok := d.keys[string(answer.ID)]
	if !ok {
		return errors.New("we don't know this key")
	}
	if key, err = d.site.Check(answer, key, challenge); err != nil {
		return err
	}
	d.keys[string(key.ID)] = key
	d.sessions.Start(w, r, d.owner[string(key.ID)])
	return nil
~~~
~~~go
	return json.NewEncoder(w).Encode(map[string]any{"site": d.site.ID, "challenge": d.ask("", "log in")})
}

func (d *door) finishLogin(w http.ResponseWriter, r *http.Request) error {
	who, err := d.proved(r, "log in")
	if err == nil {
		d.sessions.Start(w, r, who)
	}
	return err
~~~

<!-- edit: cmd/door/main.go -->
~~~go
	in := func(fresh bool, f func(http.ResponseWriter, *http.Request, session.Session)) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			s, ok := d.sessions.Get(r)
			switch {
			case !ok:
				http.Error(w, "log in first", http.StatusUnauthorized)
			case fresh && time.Since(s.Proved) > session.Fresh:
				http.Error(w, "show your passkey again", http.StatusForbidden)
			default:
				f(w, r, s)
			}
		}
	}
	mux.HandleFunc("GET /me", in(false, func(w http.ResponseWriter, r *http.Request, s session.Session) { fmt.Fprintln(w, s.Who) }))
	mux.HandleFunc("POST /invoices/delete", in(true, func(w http.ResponseWriter, r *http.Request, s session.Session) { fmt.Fprintln(w, "deleted, by", s.Who) }))
	mux.HandleFunc("POST /logout", in(false, func(w http.ResponseWriter, r *http.Request, s session.Session) { d.sessions.End(w, r) }))
	mux.HandleFunc("POST /logout/everywhere", in(false, func(w http.ResponseWriter, r *http.Request, s session.Session) {
~~~
~~~go
	in := func(f func(http.ResponseWriter, *http.Request, session.Session)) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			s, ok := d.sessions.Get(r)
			if !ok {
				http.Error(w, "log in first", http.StatusUnauthorized)
				return
			}
			f(w, r, s)
		}
	}
	mux.HandleFunc("GET /me", in(func(w http.ResponseWriter, r *http.Request, s session.Session) { fmt.Fprintln(w, s.Who) }))
	mux.HandleFunc("POST /approve", in(func(w http.ResponseWriter, r *http.Request, s session.Session) {
		json.NewEncoder(w).Encode(map[string]any{"site": d.site.ID, "challenge": d.ask(s.Who, r.FormValue("what"))})
	}))
	mux.HandleFunc("POST /invoices/delete", in(func(w http.ResponseWriter, r *http.Request, s session.Session) {
		if _, err := d.proved(r, "delete the invoices"); err != nil {
			log.Print(err)
			http.Error(w, "show your passkey", http.StatusForbidden)
			return
		}
		fmt.Fprintln(w, "deleted, by", s.Who)
	}))
	mux.HandleFunc("POST /logout", in(func(w http.ResponseWriter, r *http.Request, s session.Session) { d.sessions.End(w, r) }))
	mux.HandleFunc("POST /logout/everywhere", in(func(w http.ResponseWriter, r *http.Request, s session.Session) {
~~~

<!-- edit: cmd/door/page.html -->
~~~html
  const ask = JSON.parse(await post("/key/begin?invitation=" + location.hash.slice(1)));
~~~
~~~html
  const invitation = location.hash.slice(1);
  history.replaceState(null, "", "/"); // it works once
  const ask = JSON.parse(await post("/key/begin?invitation=" + invitation, invitation ? undefined : await approve("add a key")));
~~~

<!-- edit: cmd/door/page.html -->
~~~html
async function logIn() {
  const ask = JSON.parse(await post("/login/begin"));
  const got = await navigator.credentials.get({publicKey: {rpId: ask.site, challenge: from64(ask.challenge), userVerification: "required"}});
  await post("/login/finish", {
    id: to64(got.rawId), clientData: to64(got.response.clientDataJSON),
    authenticatorData: to64(got.response.authenticatorData), signature: to64(got.response.signature),
  });
}
~~~
~~~html
async function sign(ask) {
  const got = await navigator.credentials.get({publicKey: {rpId: ask.site, challenge: from64(ask.challenge), userVerification: "required"}});
  return {
    id: to64(got.rawId), clientData: to64(got.response.clientDataJSON),
    authenticatorData: to64(got.response.authenticatorData), signature: to64(got.response.signature),
  };
}
const logIn = async () => post("/login/finish", await sign(JSON.parse(await post("/login/begin"))));
const approve = async what => sign(JSON.parse(await post("/approve?what=" + encodeURIComponent(what))));
~~~

<!-- edit: cmd/door/page.html -->
~~~html
on("delete", () => post("/invoices/delete"));
~~~
~~~html
on("delete", async () => post("/invoices/delete", await approve("delete the invoices")));
~~~

`Fresh` can go. So can `Proved`:

<!-- edit: internal/session/session.go -->
~~~go
// Package session remembers who has logged in, from which browser, and how long ago they proved it.
~~~
~~~go
// Package session remembers who has logged in, and from which browser.
~~~

<!-- edit: internal/session/session.go -->
~~~go
	Fresh = 5 * time.Minute  // for what can't be undone
)
~~~
~~~go
)
~~~

<!-- edit: internal/session/session.go -->
~~~go
	Who    string
	Began  time.Time
	Used   time.Time
	Proved time.Time // the last time with the passkey
~~~
~~~go
	Who   string
	Began time.Time
	Used  time.Time
~~~

<!-- edit: internal/session/session.go -->
~~~go
	s.all[sha256.Sum256([]byte(token))] = &Session{Who: who, Began: now, Used: now, Proved: now}
~~~
~~~go
	s.all[sha256.Sum256([]byte(token))] = &Session{Who: who, Began: now, Used: now}
~~~

<!-- edit: cmd/door/main_test.go -->
~~~go
	"testing"
	"time"

	"keys/internal/passkey"
	"keys/internal/passkey/soft"
	"keys/internal/session"
)
~~~
~~~go
	"testing"

	"keys/internal/passkey"
	"keys/internal/passkey/soft"
)
~~~

<!-- edit: cmd/door/main_test.go -->
~~~go
	status, _ = ada.send("POST", "/key/begin?invitation="+word, nil)
	want("Ada adds another key, and is fresh", status, 200)
~~~
~~~go
	status, _ = ada.send("POST", "/key/begin", nil)
	want("another key, only with the cookie", status, 403)
	status, _ = ada.send("POST", "/key/begin", device.Login(ada.ask("/approve?what=add+a+key"), d.site.Origin))
	want("another key, and Ada has signed for it", status, 200)
~~~

<!-- edit: cmd/door/main_test.go -->
~~~go
	status, _ = phisher.send("POST", "/login/finish", device.Login(ada.ask("/key/begin"), d.site.Origin))
	want("a login with the challenge for a new key", status, 403)

	status, _ = laptop.send("POST", "/invoices/delete", nil, "Sec-Fetch-Site", "cross-site")
	want("another site sends Ada's browser", status, 403)
	status, _ = laptop.send("POST", "/invoices/delete", nil, "Sec-Fetch-Site", "same-origin")
	want("our own page", status, 200)
	d.sessions.Now = func() time.Time { return time.Now().Add(-session.Fresh - time.Second) }
	device.Count++
	old := fresh()
	status, _ = old.send("POST", "/login/finish", device.Login(old.ask("/login/begin"), d.site.Origin))
	want("a login some minutes ago", status, 200)
	status, _ = old.send("GET", "/me", nil)
	want("still in", status, 200)
	status, _ = old.send("POST", "/invoices/delete", nil)
	want("but not for this", status, 403)
	status, _ = old.send("POST", "/key/begin", nil)
	want("nor for a new key", status, 403)

	laptop.send("POST", "/logout/everywhere", nil)
	for name, b := range map[string]browser{"the first browser": ada, "the laptop": laptop, "the old one": old} {
~~~
~~~go
	status, _ = phisher.send("POST", "/login/finish", device.Login(ada.ask("/approve?what=add+a+key"), d.site.Origin))
	want("a login with the challenge for a new key", status, 403)

	bob, his := fresh(), soft.New("desk.example")
	status, _ = bob.send("POST", "/key/finish", his.Register(bob.ask("/key/begin?invitation="+d.invite("bob")), d.site.Origin))
	want("Bob comes in", status, 200)
	remove := func(b browser, key *soft.Device, what, from string) int {
		status, _ := b.send("POST", "/invoices/delete", key.Login(laptop.ask("/approve?what="+what), d.site.Origin), "Sec-Fetch-Site", from)
		return status
	}
	want("another site sends Ada's browser", remove(laptop, device, "delete+the+invoices", "cross-site"), 403)
	want("she has signed something else", remove(laptop, device, "add+a+key", "same-origin"), 403)
	want("Bob signs for Ada", remove(laptop, his, "delete+the+invoices", "same-origin"), 403)
	want("Ada signs on our page", remove(laptop, device, "delete+the+invoices", "same-origin"), 200)
	status, _ = laptop.send("POST", "/invoices/delete", nil)
	want("whoever only has her cookie", status, 403)

	laptop.send("POST", "/logout/everywhere", nil)
	for name, b := range map[string]browser{"the first browser": ada, "the laptop": laptop} {
~~~

<!-- run: go vet ./... && go test -count=1 ./internal/... ./cmd/door && go build -o bin/ ./cmd/door -->

~~~bash
go vet ./... && go test -count=1 ./internal/... ./cmd/door
go build -o bin/ ./cmd/door
~~~

~~~text
$ go vet ./... && go test -count=1 ./internal/... ./cmd/door
ok  	keys/internal/apikey	0.009s
ok  	keys/internal/cluster	0.006s
ok  	keys/internal/logins	0.011s
ok  	keys/internal/passkey	0.023s
?   	keys/internal/passkey/soft	[no test files]
ok  	keys/internal/policy	0.235s
ok  	keys/internal/reach	0.007s
ok  	keys/internal/session	0.006s
ok  	keys/internal/token	0.009s
ok  	keys/cmd/door	0.037s
$ go build -o bin/ ./cmd/door
~~~

And the thief, with the new door:

~~~text
$ curl -H "Cookie: __Host-session=…" localhost:9400/me
ada
$ curl -H "Cookie: __Host-session=…" -X POST localhost:9400/invoices/delete
show your passkey
~~~

They can still *look* at what Ada sees. That's what the 30 minutes are for, and the button "Log me out everywhere". Press it, and try the cookie once more: `log in first`.

## Check it

1. Ada loses her phone, and it was her only passkey. What now? Who else would like to use the way that you've just thought of?
2. Ada's laptop runs a bad program that can change *your page* in her browser. Does the signature for "delete the invoices" still help?
3. Why does the door say only "no", and write the reason into the log?

<details><summary>Answers</summary>

1. She needs a second passkey, made on a quiet day. Without one, somebody has to let her in again, and that's the way that attackers love most: they call the help desk. So the way back must be as strong as the front door. Two colleagues who know her face are better than a question about her first pet. An e-mail with a link makes the whole door as strong as her mailbox.
2. Only a little. The device shows which *site* is asking, and not what it's asking for. The page can say "log in" and send a request to delete. It still needs Ada's finger each time, so it can't do a thousand things at night. For large payments, banks show the amount on the device itself.
3. "We don't know this key" and "a wrong signature" are different answers. With them, a stranger can find out which keys exist. You need the difference, and they don't.

</details>

**Explain it:** Why can a phisher pass on six digits, but not the answer of a passkey? What does a session have that a passkey doesn't, and why is that dangerous? Why is "she logged in two minutes ago" weaker than "she has signed this"?

**Read.** The chapter [*Verifying an Authentication Assertion*](https://www.w3.org/TR/webauthn-3/#sctn-verifying-assertion) of the standard. It has more than twenty steps. Find your ten, and decide for two of the others whether your door needs them.
