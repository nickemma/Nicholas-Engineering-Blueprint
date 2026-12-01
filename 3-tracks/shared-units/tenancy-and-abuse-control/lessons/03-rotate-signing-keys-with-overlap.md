# 03 Rotate signing keys with overlap

> Shared unit: Tenancy and abuse control · Time: ~3 h · Builds on: 02

## The problem

Signing keys have to change. A key might leak in a backup or a log. A security policy might require a new one every year. Someone with access to it might leave. And when a key leaks, you need to replace it today, calmly, without taking the service down.

The obvious way does take it down. Say the issuer generates a new key and starts signing with it at 10:00. Every API still trusts only the old public key, so from 10:00 every newly issued token is refused, until each API happens to download the new key set. That's an outage for every client that just logged in.

So the issuer keeps the old key published as well and swaps in the new one, and the APIs pick both up. Then someone deletes the old key at 10:01 to finish the job. But at 09:58 a client got a token signed with it, valid until 10:03, and from 10:01 that token is refused. Every client mid-session is thrown out.

Both failures come from the same mistake: changing what's *used* and what's *trusted* at the same moment. They need to overlap.

## The mental model

~~~text
issuer:    stage next ─── activate next ───────────────── retire old
             (published)    (signs new tokens)              (after its last token expired)

verifiers: trust old ──┬── trust old + next ─────────────────┬── trust next
                       │                                      │
                refresh before activation              refresh after retirement

tokens:    signed by old ─────────────▶│◀── last old token expires (≤ 5 min after activation)
                               signed by next ─────────────────────────────────────▶
~~~

1. **Stage** the next key: it's published in the JWKS, but signs nothing.
2. Wait until every verifier has **refreshed** and trusts both keys.
3. **Activate** the next key: new tokens are signed with it. Old tokens still verify, because the old key is still trusted.
4. Wait until the **last token signed with the old key has expired**: at most one token lifetime.
5. **Retire** the old key, and let verifiers refresh again.

## The pattern

**Publish a key before anyone has to trust it, and keep it published until nobody can still need it.** The safe overlap is "how long verifiers take to pick up a new key set" before activation, plus "the longest a token can live" after it. Short token lifetimes make rotation cheap: with five-minute tokens, the old key is gone five minutes after activation.

## Build it

### Step 1: Re-read the key lifecycle

You wrote the three methods in lesson 01. Look at them again with the timeline in mind:

- `Stage` puts a new key in the map. `JWKS` publishes every key in the map, so a staged key is published immediately. `Issue` signs only with `i.active`, so a staged key signs nothing.
- `Activate` changes `i.active`. From that call, `Issue` signs with the new key.
- `Issue` moves the signing key's `latestExp` forward with every token. That's the issuer *remembering* when the last token it signed with each key will expire.
- `Retire` refuses while `now` is before `latestExp`, and refuses the active key. So the issuer itself enforces step 4: you can't retire a key too early, even by mistake.

### Step 2: Retire the probe

The probe did its job: you've seen what a token is and how the verifier refuses bad ones. From here, tests should *check*, not print. Delete it:

~~~bash
rm internal/identity/peek_test.go
~~~

<!-- run: rm internal/identity/peek_test.go -->

The test file you write next checks the same boundaries and fails if any of them breaks.

### Step 3: Test the token boundary

Create `internal/identity/identity_test.go`, starting with the first test:

<!-- file: internal/identity/identity_test.go -->
~~~go
package identity

import (
	"crypto/sha256"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestTokenBoundary(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	issuer := newSigner(t)
	verifier := trusted(t, issuer, "jobs")
	wrongIssuer := NewVerifier("another-issuer", "jobs")
	refresh(t, wrongIssuer, issuer)
	principal := Principal{"client", "acme", "reader"}
	secret := "test-only-generated-client-credential"
	routes := issuer.Routes(map[string]Credential{
		"client": {Secret: sha256.Sum256([]byte(secret)), Principal: principal},
	}, func() time.Time { return now })

	tokenFrom := func(password string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/token", nil)
		req.SetBasicAuth("client", password)
		recorder := httptest.NewRecorder()
		routes.ServeHTTP(recorder, req)
		return recorder
	}
	if got := tokenFrom("unrecognized-secret"); got.Code != 401 {
		t.Fatalf("unrecognized credentials: %d", got.Code)
	}
	response := tokenFrom(secret)
	var body struct {
		Token string `json:"access_token"`
	}
	if response.Code != 200 || json.Unmarshal(response.Body.Bytes(), &body) != nil {
		t.Fatal("token endpoint did not issue a token")
	}
	if got, err := verifier.Verify(body.Token, now); err != nil || got != principal {
		t.Fatalf("verified = %+v, %v", got, err)
	}

	for _, check := range []struct {
		name   string
		verify *Verifier
		at     time.Time
		token  string
	}{
		{"wrong-issuer", wrongIssuer, now, body.Token},
		{"wrong-audience", trusted(t, issuer, "reports"), now, body.Token},
		{"expired", verifier, now.Add(Lifetime), body.Token},
		{"malformed", verifier, now, "malformed"},
		{"different-key", trusted(t, newSigner(t), "jobs"), now, body.Token},
	} {
		t.Run(check.name, func(t *testing.T) {
			if _, err := check.verify.Verify(check.token, check.at); err == nil {
				t.Fatal("accepted an invalid token")
			}
		})
	}
	t.Log("credential, issuer, audience, expiry, and signature boundaries enforced")
}
~~~

- It sets up an issuer, a verifier that trusts it, and a second verifier that expects another issuer name (`another-issuer`) but loads the same keys.
- It provisions one client and goes through the real `/token` route: a wrong secret must get `401`; the right one must return a token that verifies to exactly the provisioned principal.
- Then a table of five tokens that must each be refused: the right token at a verifier for the wrong issuer, or the wrong audience (`reports`); the right token at the moment it expires; a string that isn't a token; and the right token at a verifier that trusts only a stranger's key (which is also called `first`: the ID matches, the key doesn't).
- `t.Run(check.name, …)` makes each row its own subtest, so a failure names the row.

It uses three helpers you'll add in step 5.

### Step 4: Test a rotation

Append the second test, which walks the timeline:

<!-- append: internal/identity/identity_test.go -->
~~~go
func TestKeyRotation(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	issuer := newSigner(t)
	verifier := trusted(t, issuer, "jobs")
	p := Principal{"client", "acme", "reader"}
	old, err := issuer.Issue(p, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := issuer.Stage("next"); err != nil {
		t.Fatal(err)
	}
	refresh(t, verifier, issuer)
	if err := issuer.Activate("next"); err != nil {
		t.Fatal(err)
	}
	newTime := now.Add(time.Minute)
	next, err := issuer.Issue(p, newTime)
	if err != nil {
		t.Fatal(err)
	}
	for _, token := range []string{old, next} {
		if _, err := verifier.Verify(token, newTime); err != nil {
			t.Fatal(err)
		}
	}
	if err := issuer.Retire("first", newTime); err == nil {
		t.Fatal("retired a key with live tokens")
	}
	after := now.Add(Lifetime)
	if err := issuer.Retire("first", after); err != nil {
		t.Fatal(err)
	}
	refresh(t, verifier, issuer)
	if _, err := verifier.Verify(next, after); err != nil {
		t.Fatal(err)
	}
	if _, err := verifier.Verify(old, newTime); err == nil {
		t.Fatal("retired key was accepted by the refreshed verifier")
	}
	t.Log("overlap accepted both keys; retirement waited for the old token lifetime")
}
~~~

Map it onto the timeline:

| Code | Timeline |
|---|---|
| `old, err := issuer.Issue(p, now)` | A client gets a token signed by `first` |
| `issuer.Stage("next")` then `refresh(t, verifier, issuer)` | Steps 1–2: publish `next`, verifier trusts both |
| `issuer.Activate("next")`, then `next, err := issuer.Issue(…)` a minute later | Step 3: new tokens use `next` |
| Both `old` and `next` verify | The overlap: nobody is refused |
| `Retire("first", newTime)` must fail | Too early: `old` is still valid |
| `Retire("first", after)` must succeed | Step 4: `after` is when `old` expires |
| `refresh`, then `next` verifies and `old` doesn't | Step 5: `first` is no longer trusted |

The last check verifies `old` at `newTime`, a time when it hasn't expired. It's refused anyway, because its key is gone. That's what "retired" means.

### Step 5: The helpers

Append them:

<!-- append: internal/identity/identity_test.go -->
~~~go
func newSigner(t *testing.T) *Issuer {
	t.Helper()
	issuer := NewIssuer("trainer", "jobs")
	if err := issuer.Stage("first"); err != nil {
		t.Fatal(err)
	}
	if err := issuer.Activate("first"); err != nil {
		t.Fatal(err)
	}
	return issuer
}

func trusted(t *testing.T, issuer *Issuer, audience string) *Verifier {
	t.Helper()
	v := NewVerifier("trainer", audience)
	refresh(t, v, issuer)
	return v
}

func refresh(t *testing.T, verifier *Verifier, issuer *Issuer) {
	t.Helper()
	routes := issuer.Routes(nil, time.Now)
	response := httptest.NewRecorder()
	routes.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/jwks.json", nil))
	if response.Code != 200 {
		t.Fatalf("JWKS response = %d", response.Code)
	}
	if err := verifier.ReplaceJWKS(response.Body.Bytes()); err != nil {
		t.Fatal(err)
	}
}
~~~

- `newSigner` makes an issuer with one active key, `first`.
- `trusted` makes a verifier for a given audience and loads the issuer's keys.
- `refresh` loads the key set **through the real `GET /jwks.json` route**, the same trust channel a separate API would use, rather than calling `issuer.JWKS()` directly. If the route ever published something different from `JWKS()`, these tests would notice.
- `t.Helper()` makes a failure inside a helper report the line in the test that called it, which is the line you want to look at.

~~~bash
go test -race -count=1 -v ./internal/identity
~~~

<!-- run: go test -race -count=1 -v ./internal/identity -->

~~~text
=== RUN   TestTokenBoundary
=== RUN   TestTokenBoundary/wrong-issuer
=== RUN   TestTokenBoundary/wrong-audience
=== RUN   TestTokenBoundary/expired
=== RUN   TestTokenBoundary/malformed
=== RUN   TestTokenBoundary/different-key
=== NAME  TestTokenBoundary
    identity_test.go:63: credential, issuer, audience, expiry, and signature boundaries enforced
--- PASS: TestTokenBoundary (0.02s)
    --- PASS: TestTokenBoundary/wrong-issuer (0.00s)
    --- PASS: TestTokenBoundary/wrong-audience (0.00s)
    --- PASS: TestTokenBoundary/expired (0.00s)
    --- PASS: TestTokenBoundary/malformed (0.00s)
    --- PASS: TestTokenBoundary/different-key (0.00s)
=== RUN   TestKeyRotation
    identity_test.go:106: overlap accepted both keys; retirement waited for the old token lifetime
--- PASS: TestKeyRotation (0.01s)
PASS
ok  	switchyard/tenantlab/internal/identity	1.052s
~~~

Five refusals in the boundary test, and a rotation in which both keys worked during the overlap and the old one was refused only after its tokens' lifetime. `-race` ran it all under Go's race detector, which matters because the issuer and verifier are shared between goroutines in the real server.

## Break it

Forget step 2 of the rotation. In `TestKeyRotation`, delete the `refresh(t, verifier, issuer)` line straight after `issuer.Stage("next")`, so the verifier never hears about `next` before it's activated:

~~~text
--- FAIL: TestKeyRotation (0.01s)
    identity_test.go:88: token is unverifiable: error while executing keyfunc: unknown key ID
FAIL
FAIL	switchyard/tenantlab/internal/identity	0.035s
FAIL
~~~

Line 88 is where the test verifies the token signed with `next`. The verifier has never seen that key, so it refuses: `unknown key ID`. In production, that line is every client that got a token after the activation, all refused until each API refreshes its keys. Put the line back.

## What a real issuer adds

This lab keeps keys in memory and refreshes verifiers explicitly, which is enough to show the rule. A production issuer adds three things, and each one changes the overlap:

- **Keys that survive a restart.** Here, a restart generates a new key and every outstanding token stops working. Lesson 07 shows that happening. Real issuers keep private keys in a key management service or hardware security module, so they survive restarts and are never in a file.
- **Verifiers that refresh on their own,** fetching the JWKS on a timer, say every 10 minutes, and caching it. Then "wait until every verifier trusts both" means "wait at least one refresh interval" before activating.
- **A refresh on an unknown `kid`,** rate-limited so a stream of garbage tokens can't make a verifier hammer the issuer. That shortens the outage if someone activates too soon, but doesn't remove the need to stage first.

## Check it

1. Why must a new key be published *before* it signs anything?
2. When is the earliest moment the old key can be retired, and how does `Retire` know?
3. Verifiers refresh their key set every 10 minutes, and tokens live 5. How long, at minimum, does a rotation take from staging to retiring?
4. The last check in `TestKeyRotation` verifies `old` at a time when it hasn't expired, and expects a refusal. Why?
5. Why does `refresh` go through the HTTP route instead of calling `issuer.JWKS()`?

<details>
<summary>Answers</summary>

1. Verifiers only accept keys they already trust. A key that signs before verifiers have it produces tokens that are refused everywhere until they refresh.
2. When the last token signed with it expires: at most one lifetime after activation. `Issue` records the latest expiry per key (`latestExp`), and `Retire` refuses before that time.
3. At least 15 minutes: stage, wait 10 for every verifier to refresh, activate, wait 5 for the old key's tokens to expire, retire. (Then verifiers drop it at their next refresh.)
4. Because its key has been retired and the verifier refreshed. A key's removal ends its tokens' validity whatever their `exp` says. That's also the emergency brake when a key leaks: retire it, and everything it signed stops working.
5. That's how a separate API gets the keys. Testing through the route checks what's actually published, not just what the issuer holds.

</details>

This proves a rotation done in the right order loses nobody, the issuer won't retire a key too early, and a retired key's tokens stop working. It doesn't prove anything about **tenants' data**: a valid token for Acme says nothing yet about which rows Acme can read. That's lesson 04.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `unknown key ID` for a token signed with the new key | The verifier didn't refresh between `Stage` and `Activate` | Stage, refresh, then activate |
| `key is missing, active, or still has unexpired tokens` | Retiring before `latestExp`, retiring the active key, or a typo in the ID | Wait one lifetime after activation; activate the next key first |
| `retired key was accepted by the refreshed verifier` | `refresh` ran before `Retire`, or `Retire` failed and the error was ignored | Retire first, check the error, then refresh |
| `stage the key first` | `Activate` with an ID that was never staged | Stage it; IDs must match exactly |
| The test passes but takes seconds | A real `time.Sleep` crept in | Move a `time.Time` variable forward instead; nothing here needs to wait |

Read more: [RFC 7517](https://www.rfc-editor.org/rfc/rfc7517.html), *JSON Web Key*, section 4.5 on `kid`, and section 5 on key sets.
