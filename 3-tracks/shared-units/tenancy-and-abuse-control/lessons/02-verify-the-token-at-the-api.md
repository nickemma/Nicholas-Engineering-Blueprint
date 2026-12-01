# 02 Verify the token at the API boundary

> Shared unit: Tenancy and abuse control · Time: ~4 h · Builds on: 01

## The problem

Every request to the jobs API will arrive with a header like this:

~~~text
Authorization: Bearer eyJhbGciOiJFZERTQSIsImtpZCI6ImsxIiwidHlwIjoiYXQrand0In0.eyJ0ZW5hbnQi…
~~~

To the API, that's a string. It might be a genuine token from your issuer. It might also be:

- a genuine token that expired an hour ago;
- a genuine token with its payload edited from `reader` to `writer`;
- a token signed by some other issuer, or by a key you never trusted;
- a genuine token from your issuer, but made for a *different* service;
- a token whose header says "this one isn't signed at all".

That last one isn't a joke. In 2015, several popular JWT libraries were found to accept tokens whose header said `"alg": "none"`, and others could be tricked into checking an Ed25519- or RSA-signed token as if it were an HMAC one, using the *public* key as the HMAC secret, which anyone can download. In both cases the library let the **token** decide how to check the token. An attacker writes the token, so the attacker decided.

## The mental model

~~~text
"Bearer …" ─▶ size limit ─▶ header: typ is at+jwt? kid is a key I trust?
                                      │
             signature, with THAT key and ONLY the algorithm I expect (EdDSA)
                                      │
             claims: my issuer? my audience? not expired? issued in the past?
                                      │
             lifetime no longer than 5 minutes? principal valid?
                                      ▼
                         Principal{subject, tenant, role}
~~~

Every check is something the **verifier** decided in advance: which keys, which algorithm, which issuer, which audience. The token is only allowed to say which of the already-trusted keys signed it.

## The pattern

**Decide what you trust before the request arrives, and make the token prove it matches.** Pin the algorithm. Take keys only from a snapshot you loaded through a channel you trust (here, the issuer's JWKS), never from the token. Check issuer, audience and expiry every time. Refuse anything you didn't expect, and when in doubt, refuse.

The checklist this follows is RFC 8725, *JSON Web Token Best Current Practices*, written after those library bugs.

## Build it

### Step 1: Load a trusted key set

The verifier keeps a map of trusted public keys. It gets them from a JWKS document, the one `GET /jwks.json` serves.

Create `internal/identity/verifier.go`:

<!-- file: internal/identity/verifier.go -->
~~~go
package identity

import (
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

type Verifier struct {
	name, audience string
	mu             sync.RWMutex
	keys           map[string]ed25519.PublicKey
}

func NewVerifier(name, audience string) *Verifier {
	return &Verifier{name: name, audience: audience}
}

// ReplaceJWKS accepts a public snapshot obtained through the configured
// issuer trust channel. Invalid snapshots leave the previous keys intact.
func (v *Verifier) ReplaceJWKS(raw []byte) error {
	var set keySet
	if len(raw) > 4096 || json.Unmarshal(raw, &set) != nil || len(set.Keys) < 1 || len(set.Keys) > 4 {
		return errors.New("invalid public key set")
	}
	next := make(map[string]ed25519.PublicKey, len(set.Keys))
	for _, key := range set.Keys {
		pub, err := base64.RawURLEncoding.DecodeString(key.X)
		if !ValidID(key.ID) || key.Type != "OKP" || key.Curve != "Ed25519" ||
			key.Use != "sig" || key.Alg != "EdDSA" || err != nil || len(pub) != ed25519.PublicKeySize {
			return errors.New("invalid public key")
		}
		if _, exists := next[key.ID]; exists {
			return errors.New("duplicate public key ID")
		}
		next[key.ID] = ed25519.PublicKey(pub)
	}
	v.mu.Lock()
	defer v.mu.Unlock()
	v.keys = next
	return nil
}
~~~

- `Verifier` holds the issuer name and audience it expects, and the trusted keys by ID. The `sync.RWMutex` lets many requests read the keys at once, while a key-set replacement waits for them and then runs alone.
- `ReplaceJWKS` checks the **whole** new set before using any of it:
  - at most 4 KB of JSON, with one to four keys;
  - every key is an Ed25519 signing key (`OKP`, `Ed25519`, `sig`, `EdDSA`) with a valid ID and exactly 32 bytes of public key;
  - no two keys share an ID.
- Only when every key passes does it swap the whole map in, in one assignment under the write lock. If anything is wrong, it returns an error and the **old keys stay in use**. A half-loaded set, or an empty one after a bad download, would make every request fail, or worse, trust something it shouldn't.

The comment names an assumption: the snapshot came through a *configured issuer trust channel*. In this lab, that's the same process (lesson 07) or the issuer's HTTP route in a test. In production it would be an HTTPS fetch from a fixed, configured URL. What it must never be is a URL taken from the token.

### Step 2: Verify a token

Append the check itself:

<!-- append: internal/identity/verifier.go -->
~~~go
func (v *Verifier) Verify(raw string, now time.Time) (Principal, error) {
	if len(raw) > 4096 {
		return Principal{}, errors.New("token exceeds size limit")
	}
	var claims Claims
	_, err := jwt.ParseWithClaims(raw, &claims, func(t *jwt.Token) (any, error) {
		id, valid := t.Header["kid"].(string)
		if !valid || t.Header["typ"] != "at+jwt" {
			return nil, errors.New("invalid access token header")
		}
		v.mu.RLock()
		defer v.mu.RUnlock()
		key, ok := v.keys[id]
		if !ok {
			return nil, errors.New("unknown key ID")
		}
		return key, nil
	}, jwt.WithValidMethods([]string{"EdDSA"}), jwt.WithIssuer(v.name), jwt.WithAudience(v.audience),
		jwt.WithExpirationRequired(), jwt.WithIssuedAt(), jwt.WithStrictDecoding(), jwt.WithTimeFunc(func() time.Time { return now }))
	if err != nil {
		return Principal{}, err
	}
	if claims.IssuedAt == nil || claims.ExpiresAt == nil || !claims.ExpiresAt.After(claims.IssuedAt.Time) ||
		claims.ExpiresAt.Sub(claims.IssuedAt.Time) > Lifetime {
		return Principal{}, errors.New("invalid token lifetime")
	}
	principal := Principal{claims.Subject, claims.Tenant, claims.Role}
	if !principal.Valid() {
		return Principal{}, errors.New("invalid token principal")
	}
	return principal, nil
}
~~~

- Tokens over 4 KB are refused before any parsing. A real access token here is about 330 bytes; a 4 MB "token" is only a way to make the server work.
- `jwt.ParseWithClaims` decodes the token into `Claims` and calls the **key function** (the `func(t *jwt.Token)` argument) to ask which key to check the signature with. This one:
  - refuses a header without a string `kid`, or whose `typ` isn't `at+jwt`. That stops a different kind of JWT from the same issuer, for example an ID token meant for a login page, being used as an access token;
  - looks the `kid` up among the **trusted** keys, under the read lock, and refuses an unknown one.
- The options after the key function do the rest:
  - `WithValidMethods([]string{"EdDSA"})` pins the algorithm. A header that says `none` or `HS256` is refused before any key is used.
  - `WithIssuer` and `WithAudience` require `iss` and `aud` to be exactly what this verifier was configured with.
  - `WithExpirationRequired` refuses a token without `exp`, and `WithIssuedAt` refuses one issued in the future.
  - `WithStrictDecoding` refuses base64 with stray trailing bits, so each token has exactly one valid spelling. (Padding is already refused by default.)
  - `WithTimeFunc` uses `now`, the parameter, as the current time, so tests can pin it.
- After the library's checks, two of this lab's own. The token may not claim to live longer than `Lifetime`: a token valid for a year, even genuinely signed, means a key was misused. And the principal must be valid by the same rules the issuer used.

Check it compiles:

~~~bash
go vet ./... && go build ./...
~~~

<!-- run: go vet ./... && go build ./... -->

### Step 3: Throw bad tokens at it

The probe from lesson 01 is in package `identity`, so it can reach the issuer's private key. That lets it make tokens that are **genuinely signed but wrong in exactly one way**, which is what a careful attacker, or a misconfigured issuer, would send.

The new probe uses the JWT library directly, so add it to the probe's imports in `internal/identity/peek_test.go`:

<!-- edit: internal/identity/peek_test.go -->
~~~go
	"time"
)
~~~

Replace it with:

~~~go
	"time"

	"github.com/golang-jwt/jwt/v5"
)
~~~

Then add a second probe at the end of the file:

<!-- append: internal/identity/peek_test.go -->
~~~go
func TestPeekVerify(t *testing.T) {
	issuer := NewIssuer("switchyard-lab", "tenant-jobs")
	if err := issuer.Stage("k1"); err != nil {
		t.Fatal(err)
	}
	if err := issuer.Activate("k1"); err != nil {
		t.Fatal(err)
	}
	keys, err := issuer.JWKS()
	if err != nil {
		t.Fatal(err)
	}
	verifier := NewVerifier("switchyard-lab", "tenant-jobs")
	if err := verifier.ReplaceJWKS(keys); err != nil {
		t.Fatal(err)
	}
	now := time.Unix(1_767_225_600, 0)
	good, err := issuer.Issue(Principal{Subject: "acme-view", Tenant: "acme", Role: "reader"}, now)
	if err != nil {
		t.Fatal(err)
	}
	header, payload, _ := strings.Cut(good, ".")
	payload, signature, _ := strings.Cut(payload, ".")

	// The probe is in package identity, so it can reach the issuer's private
	// key and sign tokens that are genuine but wrong in one claim.
	private := issuer.keys["k1"].private
	sign := func(typ string, claims Claims) string {
		token := jwt.NewWithClaims(jwt.SigningMethodEdDSA, claims)
		token.Header["kid"], token.Header["typ"] = "k1", typ
		signed, err := token.SignedString(private)
		if err != nil {
			t.Fatal(err)
		}
		return signed
	}
	claims := func(audience string, lifetime time.Duration, role string) Claims {
		return Claims{Tenant: "acme", Role: role, RegisteredClaims: jwt.RegisteredClaims{
			Issuer: "switchyard-lab", Audience: jwt.ClaimStrings{audience}, Subject: "acme-view",
			IssuedAt: jwt.NewNumericDate(now), ExpiresAt: jwt.NewNumericDate(now.Add(lifetime)),
		}}
	}
	encode := func(s string) string { return base64.RawURLEncoding.EncodeToString([]byte(s)) }
	raw, _ := base64.RawURLEncoding.DecodeString(payload)
	promoted := encode(strings.Replace(string(raw), `"reader"`, `"writer"`, 1))
	public, _ := base64.RawURLEncoding.DecodeString(strings.Split(strings.Split(string(keys), `"x":"`)[1], `"`)[0])
	confused := jwt.NewWithClaims(jwt.SigningMethodHS256, claims("tenant-jobs", Lifetime, "writer"))
	confused.Header["kid"], confused.Header["typ"] = "k1", "at+jwt"
	hmac, _ := confused.SignedString(public)
	other := NewIssuer("switchyard-lab", "tenant-jobs")
	if err := other.Stage("k9"); err != nil {
		t.Fatal(err)
	}
	if err := other.Activate("k9"); err != nil {
		t.Fatal(err)
	}
	stranger, _ := other.Issue(Principal{Subject: "acme-view", Tenant: "acme", Role: "writer"}, now)

	for _, c := range []struct {
		name  string
		token string
		at    time.Time
	}{
		{"genuine token", good, now},
		{"same token, 5 min later", good, now.Add(Lifetime)},
		{"reader edited to writer", header + "." + promoted + "." + signature, now},
		{`alg "none", no signature`, encode(`{"alg":"none","kid":"k1","typ":"at+jwt"}`) + "." + payload + ".", now},
		{"HS256 keyed with public key", hmac, now},
		{"signed by an unknown key", stranger, now},
		{"typ JWT, not at+jwt", sign("JWT", claims("tenant-jobs", Lifetime, "reader")), now},
		{"audience reports", sign("at+jwt", claims("reports", Lifetime, "reader")), now},
		{"one-hour lifetime", sign("at+jwt", claims("tenant-jobs", time.Hour, "reader")), now},
		{"role admin", sign("at+jwt", claims("tenant-jobs", Lifetime, "admin")), now},
	} {
		principal, err := verifier.Verify(c.token, c.at)
		if err != nil {
			fmt.Printf("%-28s → refused: %v\n", c.name, err)
		} else {
			fmt.Printf("%-28s → accepted: %+v\n", c.name, principal)
		}
	}

	err = verifier.ReplaceJWKS([]byte(`{"keys":[]}`))
	_, still := verifier.Verify(good, now)
	fmt.Printf("\nempty key set: %v; genuine token afterwards: %v\n", err, still)
}
~~~

What each case is:

| Case | How it's made |
|---|---|
| genuine token | Issued normally |
| same token, 5 min later | Checked at `now + Lifetime`, the moment it expires |
| reader edited to writer | The payload decoded, `"reader"` replaced with `"writer"`, re-encoded; the original signature kept |
| `alg "none"` | A hand-written header saying "not signed", the real payload, and an empty signature |
| HS256 keyed with public key | The classic algorithm-confusion attack: an HMAC signature whose secret is the published `x` |
| signed by an unknown key | A genuine token from a *different* issuer, key `k9` |
| typ JWT | Signed with the real key, but `typ` is `JWT` |
| audience reports | Signed with the real key, for the audience `reports` |
| one-hour lifetime | Signed with the real key, `exp` an hour after `iat` |
| role admin | Signed with the real key, role `admin` |

At the end it tries to load an empty key set, then checks the genuine token again.

~~~bash
go test -count=1 -v -run TestPeekVerify ./internal/identity
~~~

<!-- run: go test -count=1 -v -run TestPeekVerify ./internal/identity -->

~~~text
=== RUN   TestPeekVerify
genuine token                → accepted: {Subject:acme-view Tenant:acme Role:reader}
same token, 5 min later      → refused: token has invalid claims: token is expired
reader edited to writer      → refused: token signature is invalid: ed25519: verification error
alg "none", no signature     → refused: token signature is invalid: signing method none is invalid
HS256 keyed with public key  → refused: token signature is invalid: signing method HS256 is invalid
signed by an unknown key     → refused: token is unverifiable: error while executing keyfunc: unknown key ID
typ JWT, not at+jwt          → refused: token is unverifiable: error while executing keyfunc: invalid access token header
audience reports             → refused: token has invalid claims: token has invalid audience
one-hour lifetime            → refused: invalid token lifetime
role admin                   → refused: invalid token principal

empty key set: invalid public key set; genuine token afterwards: <nil>
--- PASS: TestPeekVerify (0.00s)
PASS
ok  	switchyard/tenantlab/internal/identity	0.012s
~~~

One acceptance, nine refusals, and each refusal says which check caught it. Look at where each was caught:

- **`signature is invalid`** for the edited payload: one changed word, and Ed25519 says no. This is why the tenant in a token can be trusted.
- **`signing method none is invalid`** and **`signing method HS256 is invalid`**: the pinned algorithm stopped both attacks before any key was involved.
- **`error while executing keyfunc`**: your key function refused, for an unknown `kid` or the wrong `typ`.
- **`invalid claims`**: expiry and audience, checked by the library because you asked it to.
- **`invalid token lifetime`** and **`invalid token principal`**: your own checks after the library's. The one-hour token and the `admin` token were *genuinely signed by your own key*. A signature only proves who made a token; it doesn't prove the token makes sense.

And the last line: a bad key set was refused, and the verifier kept working with the keys it had.

## Break it

Two experiments in a copy, or undo each one afterwards.

**Drop the audience check.** In `Verify`, delete `jwt.WithAudience(v.audience),` and run the probe again:

~~~text
audience reports             → accepted: {Subject:acme-view Tenant:acme Role:reader}
~~~

A token made for the `reports` service now works on the jobs API. Picture a company with ten services trusting one issuer: without an audience check, a token stolen from the least important of them works on all ten.

**Drop the algorithm pin.** Put the audience check back, then delete `jwt.WithValidMethods([]string{"EdDSA"}), ` and run again:

~~~text
alg "none", no signature     → refused: token signature is invalid: token is unverifiable: 'none' signature type is not allowed
HS256 keyed with public key  → refused: token signature is invalid: key is of invalid type: HMAC verify expects []byte
~~~

Both attacks are still refused, so it looks harmless. Read the reasons, though. `none` was stopped by a separate safety net in the library. The HS256 attack was stopped only because your key function happens to return an `ed25519.PublicKey`, and the HMAC check wants a `[]byte`. Change how keys are stored, for example to raw bytes to support a second algorithm, and the attack works. A defence you didn't write on purpose isn't one you can rely on. Put the pin back.

## Check it

1. Why does the verifier take keys only from `ReplaceJWKS`, and never from anything in the token?
2. A token signed by your own issuer's real key is refused with `invalid token lifetime`. Is the verifier wrong to refuse it?
3. What does the audience check protect against, given that the signature already proves who issued the token?
4. A new JWKS download comes back truncated. What happens to requests in the next second?
5. Why is the `typ` header checked?

<details>
<summary>Answers</summary>

1. The token is written by whoever sends it. If it could supply its own key (some JWT headers allow embedding one, or a URL to fetch one from), an attacker would sign with their own key and point at it. Trust has to come from configuration, not from the thing being checked.
2. No. A valid signature proves the issuer's key made it, not that the issuer meant to. A token living longer than this system ever issues means a bug, a misused key, or a tampered issuer; refusing is the safe reading.
3. Tokens that the same issuer made for other services. Without it, a token for any service that trusts the issuer works on every other one.
4. Nothing changes. `ReplaceJWKS` refuses the bad set and keeps the old keys, so tokens signed with them keep verifying.
5. So that other JWTs from the same issuer, made for other purposes (an ID token for a login page, say), can't be used as access tokens.

</details>

This proves the verifier refuses forged, edited, expired, misdirected and nonsensical tokens, and survives a bad key set. It doesn't prove the issuer and verifier stay in step when keys **change**. That's lesson 03.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| The genuine token is refused with `unknown key ID` | The verifier's key set was loaded before the key was staged, or from another issuer | Load the JWKS after `Stage`; check both use the same issuer |
| The genuine token is refused with `token has invalid issuer` or `audience` | Verifier and issuer were created with different names | `NewIssuer` and `NewVerifier` must get the same two strings |
| Every token refused with `token is expired` | The `now` passed to `Verify` is later than `exp`, often a test clock that moved on | Pass the time the request is checked at |
| `invalid public key set` | The JSON isn't a JWKS of 1–4 Ed25519 signing keys | Print the document; check it came from `/jwks.json` |
| `undefined: jwt` in the probe | The import edit was missed | Add `"github.com/golang-jwt/jwt/v5"` to the probe's imports |

Read more: [RFC 8725](https://www.rfc-editor.org/rfc/rfc8725.html), *JWT Best Current Practices*, section 2 (the attacks) and section 3 (the checks this lesson makes).
