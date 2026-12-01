# 01 Issue a tenant access token

> Shared unit: Tenancy and abuse control · Time: ~4 h · Builds on: 00

## The problem

Acme's dashboard asks the jobs API for a job like this:

~~~text
GET /jobs/shared?tenant=acme
~~~

It works. Then someone at Blue opens their browser's developer tools, sees their own dashboard send `?tenant=blue`, and changes one word. Now they're reading Acme's job. Nothing was hacked. The API simply believed what the request said.

The tenant has to come from somewhere the caller can't edit. The first idea is to give every client a secret and send it with every request. That works for one service, but it spreads badly: every service that checks requests needs a copy of every client's secret, a leak at any one of them is a leak of all of them, and a secret sent a million times a day doesn't expire.

The usual answer is to send the secret **once**, to one service whose only job is checking secrets, and get back a short-lived **access token**: a statement like "this is client `acme-view`, tenant `acme`, role `reader`, valid for five minutes", with a signature from the issuer. The jobs API then checks the signature. It never sees the secret, and it doesn't need a database of clients.

This lesson builds that issuer.

## The mental model

~~~text
client ID + secret ──POST /token──▶ issuer
                                     │ checks the secret against its provisioned record
                                     │ reads subject, tenant and role FROM THAT RECORD
                                     │ signs them with its private key
client ◀──── access token (5 min) ───┘

anyone ──GET /jwks.json──▶ issuer's PUBLIC keys, to check signatures with
~~~

The token format is **JWT** (JSON Web Token). A JWT is three parts joined by dots:

~~~text
header . payload . signature
~~~

The header and payload are JSON, encoded as **base64url** (base64 with `-` and `_` instead of `+` and `/`, and no `=` padding, so the token is safe in a URL or header). The signature covers the first two parts. Two consequences shape everything that follows:

- A JWT is **signed, not encrypted**. Anyone holding one can read the payload. Never put a secret in it.
- Change a single character of the header or payload and the signature no longer matches. That's what makes the tenant in it trustworthy.

The signature here uses **Ed25519**, an asymmetric algorithm. The issuer keeps a **private key** and signs with it. It publishes the matching **public key**, which can check signatures but can't make them, and can't be turned back into the private key. So the issuer can hand its public keys to every API, publicly, as a **JWKS** (JSON Web Key Set), and none of those APIs can mint tokens.

## The pattern

**The tenant and role come from provisioning, never from the request.** The issuer authenticates the client with its secret, then reads who it is from its own records. A field in the request that claims a tenant is ignored.

Then: **sign with a private key that never leaves the issuer, publish only public keys, and keep tokens short-lived.** An access token is a *bearer* token: whoever holds it can use it, like cash. A five-minute lifetime limits what a stolen one is worth.

## Build it

### Step 1: Create the module

The module pins four libraries: `golang-jwt/jwt` for token signing and checking, `pgx` for PostgreSQL (lesson 04), `go-redis` (lesson 06), and `x/time` for the in-memory rate limiter (lesson 05). Pinning them all now means `go.sum` is written once.

Create `go.mod`:

<!-- file: go.mod -->
~~~text
module switchyard/tenantlab

go 1.26.6

require (
	github.com/golang-jwt/jwt/v5 v5.3.1
	github.com/jackc/pgx/v5 v5.11.0
	github.com/redis/go-redis/v9 v9.22.0
	golang.org/x/time v0.15.0
)

require (
	github.com/cespare/xxhash/v2 v2.3.0 // indirect
	github.com/jackc/pgpassfile v1.0.0 // indirect
	github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 // indirect
	github.com/jackc/puddle/v2 v2.2.2 // indirect
	go.uber.org/atomic v1.11.0 // indirect
	golang.org/x/sync v0.17.0 // indirect
	golang.org/x/sys v0.48.0 // indirect
	golang.org/x/text v0.29.0 // indirect
)
~~~

The second `require` block lists libraries those four depend on. `// indirect` means your code doesn't import them itself.

Create `go.sum`, the checksums Go checks every download against:

<!-- file: go.sum -->
~~~text
github.com/bsm/ginkgo/v2 v2.12.0 h1:Ny8MWAHyOepLGlLKYmXG4IEkioBysk6GpaRTLC8zwWs=
github.com/bsm/ginkgo/v2 v2.12.0/go.mod h1:SwYbGRRDovPVboqFv0tPTcG1sN61LM1Z4ARdbAV9g4c=
github.com/bsm/gomega v1.27.10 h1:yeMWxP2pV2fG3FgAODIY8EiRE3dy0aeFYt4l7wh6yKA=
github.com/bsm/gomega v1.27.10/go.mod h1:JyEr/xRbxbtgWNi8tIEVPUYZ5Dzef52k01W3YH0H+O0=
github.com/cespare/xxhash/v2 v2.3.0 h1:UL815xU9SqsFlibzuggzjXhog7bL6oX9BbNZnL2UFvs=
github.com/cespare/xxhash/v2 v2.3.0/go.mod h1:VGX0DQ3Q6kWi7AoAeZDth3/j3BFtOZR5XLFGgcrjCOs=
github.com/davecgh/go-spew v1.1.0/go.mod h1:J7Y8YcW2NihsgmVo/mv3lAwl/skON4iLHjSsI+c5H38=
github.com/davecgh/go-spew v1.1.1 h1:vj9j/u1bqnvCEfJOwUhtlOARqs3+rkHYY13jYWTU97c=
github.com/davecgh/go-spew v1.1.1/go.mod h1:J7Y8YcW2NihsgmVo/mv3lAwl/skON4iLHjSsI+c5H38=
github.com/golang-jwt/jwt/v5 v5.3.1 h1:kYf81DTWFe7t+1VvL7eS+jKFVWaUnK9cB1qbwn63YCY=
github.com/golang-jwt/jwt/v5 v5.3.1/go.mod h1:fxCRLWMO43lRc8nhHWY6LGqRcf+1gQWArsqaEUEa5bE=
github.com/jackc/pgpassfile v1.0.0 h1:/6Hmqy13Ss2zCq62VdNG8tM1wchn8zjSGOBJ6icpsIM=
github.com/jackc/pgpassfile v1.0.0/go.mod h1:CEx0iS5ambNFdcRtxPj5JhEz+xB6uRky5eyVu/W2HEg=
github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761 h1:iCEnooe7UlwOQYpKFhBabPMi4aNAfoODPEFNiAnClxo=
github.com/jackc/pgservicefile v0.0.0-20240606120523-5a60cdf6a761/go.mod h1:5TJZWKEWniPve33vlWYSoGYefn3gLQRzjfDlhSJ9ZKM=
github.com/jackc/pgx/v5 v5.11.0 h1:IzBBtyK9AHqf98cctWFifYSci2hgQR/cd56wB4p+ogg=
github.com/jackc/pgx/v5 v5.11.0/go.mod h1:mal1tBGAFfLHvZzaYh77YS/eC6IX9OWbRV1QIIM0Jn4=
github.com/jackc/puddle/v2 v2.2.2 h1:PR8nw+E/1w0GLuRFSmiioY6UooMp6KJv0/61nB7icHo=
github.com/jackc/puddle/v2 v2.2.2/go.mod h1:vriiEXHvEE654aYKXXjOvZM39qJ0q+azkZFrfEOc3H4=
github.com/klauspost/cpuid/v2 v2.2.10 h1:tBs3QSyvjDyFTq3uoc/9xFpCuOsJQFNPiAhYdw2skhE=
github.com/klauspost/cpuid/v2 v2.2.10/go.mod h1:hqwkgyIinND0mEev00jJYCxPNVRVXFQeu1XKlok6oO0=
github.com/pmezard/go-difflib v1.0.0 h1:4DBwDE0NGyQoBHbLQYPwSUPoCMWR5BEzIk/f1lZbAQM=
github.com/pmezard/go-difflib v1.0.0/go.mod h1:iKH77koFhYxTK1pcRnkKkqfTogsbg7gZNVY4sRDYZ/4=
github.com/redis/go-redis/v9 v9.22.0 h1:laDvpYXTJtZLloinw1fA5Kqd6HAEH2XKxOkG/PDq2F0=
github.com/redis/go-redis/v9 v9.22.0/go.mod h1:y2g0Wj8rQvuK0ELM+oxSudcLtC09JScs98I/X9gRWY4=
github.com/stretchr/objx v0.1.0/go.mod h1:HFkY916IF+rwdDfMAkV7OtwuqBVzrE8GR6GFx+wExME=
github.com/stretchr/testify v1.3.0/go.mod h1:M5WIy9Dh21IEIfnGCwXGc5bZfKNJtfHm1UVUgZn+9EI=
github.com/stretchr/testify v1.7.0/go.mod h1:6Fq8oRcR53rry900zMqJjRRixrwX3KX962/h/Wwjteg=
github.com/stretchr/testify v1.11.1 h1:7s2iGBzp5EwR7/aIZr8ao5+dra3wiQyKjjFuvgVKu7U=
github.com/stretchr/testify v1.11.1/go.mod h1:wZwfW3scLgRK+23gO65QZefKpKQRnfz6sD981Nm4B6U=
github.com/zeebo/xxh3 v1.1.0 h1:s7DLGDK45Dyfg7++yxI0khrfwq9661w9EN78eP/UZVs=
github.com/zeebo/xxh3 v1.1.0/go.mod h1:IisAie1LELR4xhVinxWS5+zf1lA4p0MW4T+w+W07F5s=
go.uber.org/atomic v1.11.0 h1:ZvwS0R+56ePWxUNi+Atn9dWONBPp/AUETXlHW0DxSjE=
go.uber.org/atomic v1.11.0/go.mod h1:LUxbIzbOniOlMKjJjyPfpl4v+PKK2cNJn91OQbhoJI0=
golang.org/x/sync v0.17.0 h1:l60nONMj9l5drqw6jlhIELNv9I0A4OFgRsG9k2oT9Ug=
golang.org/x/sync v0.17.0/go.mod h1:9KTHXmSnoGruLpwFjVSX0lNNA75CykiMECbovNTZqGI=
golang.org/x/sys v0.48.0 h1:bbX/i/6MgT9BVLM9RT1thmxL04yeTAhbEz4SyadbXoo=
golang.org/x/sys v0.48.0/go.mod h1:hNLxWAXmnKAxqDtdwIYC4bM9oQPEecfsnNMuSxOs3og=
golang.org/x/text v0.29.0 h1:1neNs90w9YzJ9BocxfsQNHKuAT4pkghyXc4nhZ6sJvk=
golang.org/x/text v0.29.0/go.mod h1:7MhJOA9CD2qZyOKYazxdYMF85OwPdEr9jTtBpO7ydH4=
golang.org/x/time v0.15.0 h1:bbrp8t3bGUeFOx08pvsMYRTCVSMk89u4tKbNOZbp88U=
golang.org/x/time v0.15.0/go.mod h1:Y4YMaQmXwGQZoFaVFk4YpCt4FLQMYKZe9oeV/f4MSno=
gopkg.in/check.v1 v0.0.0-20161208181325-20d25e280405/go.mod h1:Co6ibVJAznAaIkqp8huTwlJQCZ016jof/cbN4VW5Yz0=
gopkg.in/yaml.v3 v3.0.0-20200313102051-9f266ea9e77c/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
gopkg.in/yaml.v3 v3.0.1 h1:fxVm/GzAzEWqLHuvctI91KS9hhNmmWOoWu0XTYJS7CA=
gopkg.in/yaml.v3 v3.0.1/go.mod h1:K4uyk7z7BCEPqu6E+C64Yfv1cQ7kz7rIZviUmN+EgEM=
~~~

You never edit `go.sum` by hand in your own projects: `go mod tidy` writes it. It's given here so your build uses exactly the versions the lessons were captured with.

<details>
<summary>Hint: <code>missing go.sum entry</code> or <code>verifying module: checksum mismatch</code></summary>

The file was copied incompletely or with changed whitespace. Copy it again, whole. A checksum mismatch means the downloaded code differs from what was recorded, which is exactly what `go.sum` exists to catch; don't "fix" it by deleting the line.

</details>

### Step 2: Principals and identifiers

The issuer lives in one file, `internal/identity/issuer.go`, built in four parts. The first part says what a **principal** is.

Create `internal/identity/issuer.go`:

<!-- file: internal/identity/issuer.go -->
~~~go
package identity

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"regexp"
	"sort"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

const Lifetime = 5 * time.Minute

var identifier = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$`)

func ValidID(value string) bool { return identifier.MatchString(value) }

type Principal struct {
	Subject string
	Tenant  string
	Role    string
}

func (p Principal) Valid() bool {
	return ValidID(p.Subject) && ValidID(p.Tenant) && (p.Role == "reader" || p.Role == "writer")
}
~~~

- `Lifetime` is how long every token lives: five minutes. The verifier in lesson 02 also uses it, to refuse tokens that claim to live longer.
- `ValidID` accepts 1–64 characters of letters, digits, `_` and `-`, starting with a letter or digit. Client IDs, tenant names, key IDs and job IDs all go through it. Those values end up in tokens, URLs, SQL parameters and Redis key names, and a short, plain alphabet means none of them can smuggle in a `/`, a `:`, a space or a 10 MB string.
- `Principal` is *who a request acts as*: the subject (the client's ID), its tenant and its role.
- `Valid` allows exactly two roles. A principal with role `admin`, or an empty tenant, is invalid everywhere in this unit, so a typo in provisioning fails loudly instead of granting something odd.

### Step 3: The claims and the key ring

Append the types for what goes *in* a token and what the issuer holds:

<!-- append: internal/identity/issuer.go -->
~~~go
type Claims struct {
	Tenant string `json:"tenant"`
	Role   string `json:"role"`
	jwt.RegisteredClaims
}

type jwk struct {
	ID    string `json:"kid"`
	Type  string `json:"kty"`
	Curve string `json:"crv"`
	Use   string `json:"use"`
	Alg   string `json:"alg"`
	X     string `json:"x"`
}

type keySet struct {
	Keys []jwk `json:"keys"`
}

type signingKey struct {
	private   ed25519.PrivateKey
	latestExp time.Time
}

type Issuer struct {
	name, audience string
	mu             sync.Mutex
	keys           map[string]*signingKey
	active         string
}
~~~

- `Claims` is the token's payload. `Tenant` and `Role` are this lab's own claims. `jwt.RegisteredClaims` is embedded, so its fields appear at the same level in the JSON: `iss` (issuer), `sub` (subject), `aud` (audience: which service the token is for), `exp` (expires at) and `iat` (issued at). Those are the standard names from the JWT specification.
- `jwk` is one public key in the published set. `kid` names the key, `kty: "OKP"` and `crv: "Ed25519"` say what kind of key it is, `use: "sig"` and `alg: "EdDSA"` say it's only for checking signatures, and `x` is the 32-byte public key itself, base64url-encoded. The private part of an Ed25519 key would be called `d`. There is no `d` field in this struct, so there's no way to publish it by accident.
- `signingKey` pairs a private key with `latestExp`: the expiry of the last token it signed. Lesson 03 uses that to decide when a key can be thrown away.
- `Issuer` has a name and an audience (written into every token), a map of keys by ID, the ID of the **active** key (the one that signs), and a mutex, because the HTTP server will call it from many goroutines at once.

### Step 4: The key's life

A key goes through three stages: it's **staged** (published, but not yet signing), **activated** (signing new tokens), then **retired** (deleted, once no token it signed can still be in use). Append them:

<!-- append: internal/identity/issuer.go -->
~~~go
func NewIssuer(name, audience string) *Issuer {
	return &Issuer{name: name, audience: audience, keys: make(map[string]*signingKey)}
}

// Stage adds a key to the public JWKS before it can sign any tokens.
func (i *Issuer) Stage(id string) error {
	if !ValidID(id) {
		return errors.New("invalid key ID")
	}
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return err
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	if _, exists := i.keys[id]; exists || len(i.keys) == 4 {
		return errors.New("duplicate key ID or key set full")
	}
	i.keys[id] = &signingKey{private: private}
	return nil
}

func (i *Issuer) Activate(id string) error {
	i.mu.Lock()
	defer i.mu.Unlock()
	if _, ok := i.keys[id]; !ok {
		return errors.New("stage the key first")
	}
	i.active = id
	return nil
}

func (i *Issuer) Retire(id string, now time.Time) error {
	i.mu.Lock()
	defer i.mu.Unlock()
	key, ok := i.keys[id]
	if !ok || id == i.active || now.Before(key.latestExp) {
		return errors.New("key is missing, active, or still has unexpired tokens")
	}
	delete(i.keys, id)
	return nil
}
~~~

- `Stage` generates a fresh Ed25519 key pair from the operating system's random source and adds it to the ring. It refuses an invalid ID, a duplicate, or a fifth key (four is plenty for a rotation, and a bounded set keeps the published JWKS small).
- `Activate` makes a staged key the signing key. It refuses a key that was never staged.
- `Retire` deletes a key, but refuses if it's the active key or if `now` is before the expiry of the last token it signed.

Why stage before activating, and why wait before retiring, is lesson 03. For now: the server will stage one key and activate it at startup.

### Step 5: Sign tokens and publish the public keys

Append the last part:

<!-- append: internal/identity/issuer.go -->
~~~go
func (i *Issuer) Issue(p Principal, now time.Time) (string, error) {
	if !p.Valid() {
		return "", errors.New("invalid provisioned principal")
	}
	i.mu.Lock()
	defer i.mu.Unlock()
	key, ok := i.keys[i.active]
	if !ok {
		return "", errors.New("no active signing key")
	}
	expires := jwt.NewNumericDate(now.Add(Lifetime))
	token := jwt.NewWithClaims(jwt.SigningMethodEdDSA, Claims{
		Tenant: p.Tenant, Role: p.Role,
		RegisteredClaims: jwt.RegisteredClaims{
			Issuer: i.name, Audience: jwt.ClaimStrings{i.audience}, Subject: p.Subject,
			IssuedAt: jwt.NewNumericDate(now), ExpiresAt: expires,
		},
	})
	token.Header["kid"] = i.active
	token.Header["typ"] = "at+jwt"
	signed, err := token.SignedString(key.private)
	if err == nil && expires.After(key.latestExp) {
		key.latestExp = expires.Time
	}
	return signed, err
}

func (i *Issuer) JWKS() ([]byte, error) {
	i.mu.Lock()
	defer i.mu.Unlock()
	keys := make([]jwk, 0, len(i.keys))
	for id, key := range i.keys {
		pub := key.private.Public().(ed25519.PublicKey)
		keys = append(keys, jwk{id, "OKP", "Ed25519", "sig", "EdDSA", base64.RawURLEncoding.EncodeToString(pub)})
	}
	sort.Slice(keys, func(a, b int) bool { return keys[a].ID < keys[b].ID })
	return json.Marshal(keySet{Keys: keys})
}
~~~

`Issue`:

1. Refuses an invalid principal before doing anything else.
2. Takes the lock and finds the active key. With no active key it returns an error, so it can never sign with nothing.
3. Builds the claims. `now` is a parameter rather than `time.Now()` inside, so tests can pin the clock; the token expires `Lifetime` after it.
4. Adds two header fields. `kid` names the signing key, so a verifier holding several public keys knows which one to use. `typ: "at+jwt"` marks it as an *access token*, the type defined in RFC 9068; lesson 02 refuses tokens of any other type.
5. Signs, and if that worked, moves the key's `latestExp` forward.

`JWKS` builds the published set from each key's **public** half (`key.private.Public()`), sorts it by ID so the output is stable, and encodes it as JSON.

Check that it compiles:

~~~bash
go vet ./... && go build ./...
~~~

<!-- run: go vet ./... && go build ./... -->

No output means no problems.

<details>
<summary>Hint: <code>"…" imported and not used</code> or <code>undefined: …</code></summary>

One of the four parts is missing or was pasted out of order. The imports in part 1 are only all used once part 4 is in place. Compare the end of your file with the end of part 4.

</details>

### Step 6: The token endpoint

The issuer needs an HTTP face: a route that exchanges a client's ID and secret for a token, and one that publishes the keys.

Create `internal/identity/http.go`:

<!-- file: internal/identity/http.go -->
~~~go
package identity

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"net/http"
	"time"
)

type Credential struct {
	Secret    [sha256.Size]byte
	Principal Principal
}

// Routes binds client credentials to a provisioned principal.
func (i *Issuer) Routes(clients map[string]Credential, now func() time.Time) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /jwks.json", func(w http.ResponseWriter, r *http.Request) {
		keys, err := i.JWKS()
		if err != nil {
			http.Error(w, "key set unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(keys)
	})
	mux.HandleFunc("POST /token", func(w http.ResponseWriter, r *http.Request) {
		id, secret, present := r.BasicAuth()
		client, known := clients[id]
		hash := sha256.Sum256([]byte(secret))
		match := subtle.ConstantTimeCompare(hash[:], client.Secret[:]) == 1
		if !present || !known || !match {
			w.Header().Set("WWW-Authenticate", `Basic realm="switchyard-lab"`)
			http.Error(w, "client authentication required", http.StatusUnauthorized)
			return
		}
		token, err := i.Issue(client.Principal, now())
		if err != nil {
			http.Error(w, "token unavailable", http.StatusServiceUnavailable)
			return
		}
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": token, "token_type": "Bearer", "expires_in": int(Lifetime.Seconds()),
		})
	})
	return mux
}
~~~

- `Credential` is a provisioned client: the SHA-256 hash of its secret, and its principal. Storing a hash means the server's memory (or a config dump) never holds the secret itself.
- `GET /jwks.json` serves the public key set.
- `POST /token` reads the client ID and secret with HTTP **Basic** authentication: the `Authorization: Basic …` header that `curl -u id:secret` sends.
- It hashes the presented secret and compares hashes with `subtle.ConstantTimeCompare`. An ordinary `==` stops at the first different byte, so a wrong secret that shares a long prefix with the right one takes measurably longer to reject. Over many tries, an attacker can use that timing to guess a secret byte by byte. Constant-time comparison takes the same time whatever matches.
- It computes the hash and the comparison **before** deciding, even for an unknown client (whose `Secret` is all zeros), and then checks all three conditions together. Unknown client, missing header and wrong secret all get the same `401` and the same `WWW-Authenticate` header, so the response doesn't tell a caller which client IDs exist.
- On success it issues a token for `client.Principal`, the record. Nothing from the request body is read. Lesson 07's server fills `clients` from a file.
- `Cache-Control: no-store` tells browsers and proxies not to keep a copy of a response that contains a live token.
- The reply has the standard OAuth fields: `access_token`, `token_type: "Bearer"` and `expires_in` (seconds).

### Step 7: Look inside a token

There's nothing to call these from yet: the server arrives in lesson 07. But a Go test can call the routes directly, with `httptest`, and print what comes back. This one is a **probe**, not a real test: it prints rather than checks, so you can see a token being made. Lesson 03 replaces it with real tests.

Create `internal/identity/peek_test.go`:

<!-- file: internal/identity/peek_test.go -->
~~~go
package identity

import (
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// TestPeekIssue is a lesson probe. It prints what the issuer hands out.
// Lesson 03 replaces it with real tests.
func TestPeekIssue(t *testing.T) {
	issuer := NewIssuer("switchyard-lab", "tenant-jobs")
	if err := issuer.Stage("k1"); err != nil {
		t.Fatal(err)
	}
	if err := issuer.Activate("k1"); err != nil {
		t.Fatal(err)
	}
	clients := map[string]Credential{"acme-view": {
		Secret:    sha256.Sum256([]byte("acme-view-test-secret")),
		Principal: Principal{Subject: "acme-view", Tenant: "acme", Role: "reader"},
	}}
	clock := func() time.Time { return time.Unix(1_767_225_600, 0) } // 2026-01-01 00:00 UTC
	routes := issuer.Routes(clients, clock)
	send := func(method, path, user, secret, body string) *httptest.ResponseRecorder {
		request := httptest.NewRequest(method, path, strings.NewReader(body))
		if user != "" {
			request.SetBasicAuth(user, secret)
		}
		recorder := httptest.NewRecorder()
		routes.ServeHTTP(recorder, request)
		return recorder
	}

	keys := send("GET", "/jwks.json", "", "", "")
	fmt.Printf("GET /jwks.json → %d\n%s\n\n", keys.Code, keys.Body)

	refused := send("POST", "/token", "acme-view", "wrong-secret", "")
	fmt.Printf("POST /token, wrong secret → %d, WWW-Authenticate: %s\n\n",
		refused.Code, refused.Header().Get("WWW-Authenticate"))

	issued := send("POST", "/token", "acme-view", "acme-view-test-secret", `{"tenant":"blue","role":"writer"}`)
	fmt.Printf("POST /token, right secret → %d, Cache-Control: %s\n%s\n",
		issued.Code, issued.Header().Get("Cache-Control"), issued.Body)
	if issued.Code != 200 {
		t.Fatal("no token issued")
	}

	_, rest, _ := strings.Cut(issued.Body.String(), `"access_token":"`)
	token, _, _ := strings.Cut(rest, `"`)
	parts := strings.Split(token, ".")
	fmt.Printf("the token has %d parts\n", len(parts))
	for i, name := range []string{"header", "payload"} {
		decoded, err := base64.RawURLEncoding.DecodeString(parts[i])
		if err != nil {
			t.Fatal(err)
		}
		fmt.Printf("%-10s %s\n", name+":", decoded)
	}
	signature, _ := base64.RawURLEncoding.DecodeString(parts[2])
	fmt.Printf("%-10s %d bytes\n", "signature:", len(signature))
}
~~~

- It provisions one client, `acme-view`, a reader in tenant `acme`, with a test-only secret.
- The clock is fixed at 2026-01-01 00:00 UTC (Unix time 1767225600), so the token's times are the same on every run.
- It asks for the key set, then for a token with the wrong secret, then with the right one. The successful request also sends a body asking for tenant `blue` and role `writer`.
- It splits the token at the dots and decodes the first two parts with `base64.RawURLEncoding` (base64url, no padding).

~~~bash
go test -count=1 -v -run TestPeekIssue ./internal/identity
~~~

<!-- run: go test -count=1 -v -run TestPeekIssue ./internal/identity -->

~~~text
=== RUN   TestPeekIssue
GET /jwks.json → 200
{"keys":[{"kid":"k1","kty":"OKP","crv":"Ed25519","use":"sig","alg":"EdDSA","x":"I6-x2F072iyhW0Ncz-hwwZK7Bgq7uAfBZMas-RJCsho"}]}

POST /token, wrong secret → 401, WWW-Authenticate: Basic realm="switchyard-lab"

POST /token, right secret → 200, Cache-Control: no-store
{"access_token":"eyJhbGciOiJFZERTQSIsImtpZCI6ImsxIiwidHlwIjoiYXQrand0In0.eyJ0ZW5hbnQiOiJhY21lIiwicm9sZSI6InJlYWRlciIsImlzcyI6InN3aXRjaHlhcmQtbGFiIiwic3ViIjoiYWNtZS12aWV3IiwiYXVkIjpbInRlbmFudC1qb2JzIl0sImV4cCI6MTc2NzIyNTkwMCwiaWF0IjoxNzY3MjI1NjAwfQ.20-aLflwFHbCK_umwqE8DSbBc7XPuwYJDgXCIEomNql4qJM7QQC_i8u7radnMnQb-6Fbb_ZeymTAiAjV12buBg","expires_in":300,"token_type":"Bearer"}

the token has 3 parts
header:    {"alg":"EdDSA","kid":"k1","typ":"at+jwt"}
payload:   {"tenant":"acme","role":"reader","iss":"switchyard-lab","sub":"acme-view","aud":["tenant-jobs"],"exp":1767225900,"iat":1767225600}
signature: 64 bytes
--- PASS: TestPeekIssue (0.00s)
PASS
ok  	switchyard/tenantlab/internal/identity	0.011s
~~~

Your `x` value and the token's last part differ: each run generates a new key. Read it top to bottom:

- The key set has one key, `k1`, with only public fields. No `d`.
- The wrong secret got `401` and a `WWW-Authenticate` header naming the scheme to use.
- The right secret got `200`, a token, and `no-store`.
- The header says how it was signed (`EdDSA`), with which key (`k1`), and what it is (`at+jwt`).
- The payload says tenant **`acme`**, role **`reader`**, although the request body asked for `blue` and `writer`. The record decided.
- `exp − iat` is 300 seconds: five minutes.
- The signature is 64 bytes, the size of every Ed25519 signature.

You just read the whole payload without any key. So can anyone who sees the token: in a log line, a browser's history, an error report. That's why the token holds only the principal, and why it expires quickly.

## Break it

Delete the three lines that call `issuer.Activate("k1")` in the probe, so the key is staged but never activated, and run it again:

~~~text
=== RUN   TestPeekIssue
GET /jwks.json → 200
{"keys":[{"kid":"k1","kty":"OKP","crv":"Ed25519","use":"sig","alg":"EdDSA","x":"XEHUdKM-0ectq6KqNQc7ri6m7tQuJ294WLMlv2AOm5Q"}]}

POST /token, wrong secret → 401, WWW-Authenticate: Basic realm="switchyard-lab"

POST /token, right secret → 503, Cache-Control:
token unavailable

    peek_test.go:47: no token issued
--- FAIL: TestPeekIssue (0.00s)
FAIL
FAIL	switchyard/tenantlab/internal/identity	0.009s
FAIL
~~~

The key set still lists `k1`: staging publishes. But nothing signs, so the token route answers `503 token unavailable` instead of issuing something unsigned or crashing. Failing closed like this is what you want from security code: when something is missing, refuse.

Put the three lines back before you go on.

## Check it

1. A client sends `{"tenant":"blue"}` in its `/token` request. Where in the code is that ignored, and where does the tenant come from instead?
2. Someone copies an access token out of a log file. What can they learn from it, what can they do with it, and for how long?
3. Why hash the stored secret, and why compare hashes in constant time?
4. Why is it safe to publish `x` to the world, and what would publishing `d` allow?
5. Why does every token carry a `kid` in its header?

<details>
<summary>Answers</summary>

1. The `/token` handler never reads the body. It issues a token for `client.Principal`, the provisioned record found by the client ID that the secret authenticated.
2. They can read the subject, tenant, role and times, since the payload is only encoded. They can call the API as that client, with that client's role, until `exp`: at most five minutes after it was issued. That's why the lifetime is short and responses aren't cached.
3. Hashing means the server never holds the secret itself, only something that can check it. A constant-time comparison takes the same time whichever bytes differ, so response timing can't be used to guess the secret byte by byte.
4. `x` is the public key: it checks signatures but can't make them, and the private key can't be computed from it. `d` is the private key: anyone holding it could sign tokens for any tenant and role.
5. So a verifier holding several public keys (during a rotation, lesson 03) knows which one to check the signature with, instead of trying them all.

</details>

This proves the issuer mints tokens only for provisioned clients, takes the principal from its records, and publishes only public keys. It doesn't prove anything *checks* those tokens yet. That's lesson 02.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `invalid provisioned principal` from `Issue` | A role other than `reader`/`writer`, or an ID outside `ValidID`'s alphabet | Fix the principal; an ID like `acme view` or `acme.view` is refused |
| `POST /token` → `503` | No active key: `Activate` wasn't called, or was called with an ID that wasn't staged | Stage, then activate the same ID |
| `POST /token` → `401` with the right secret | The `Credential` holds the hash of a different string, or the client ID differs | Compare `sha256.Sum256([]byte(secret))` with the stored hash; check the ID's spelling |
| `duplicate key ID or key set full` | Staging an ID twice, or a fifth key | Use a new ID; retire an old key first |
| The decoded payload shows the wrong tenant | The record in `clients` is wrong | The token says what the record says; fix provisioning |

Read more: [RFC 7519](https://www.rfc-editor.org/rfc/rfc7519.html), the JWT specification, sections 1–4 (short), and [RFC 9068](https://www.rfc-editor.org/rfc/rfc9068.html), the profile for JWT access tokens that this lab follows.
