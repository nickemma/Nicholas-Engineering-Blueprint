# 02 Model the trust boundary

> Module: Shipping safely · Time: ~5 h · Builds on: 01

## The problem

Core 07's metadata peers (`metad`) listen on Unix sockets and trust whoever connects: anyone who can open the socket can read and change Switchyard's metadata. That was fine while only the peers themselves talked to each other. Now clients on the network need to read metadata, and a few need to change it. Exposing the sockets to them is out of the question, so you'll put a **gateway** in front.

Most real security failures aren't broken cryptography. They're a server that believed something the client told it. The client sends `"role": "admin"`, and the server reads it. The client sends two requests stuck together, and the server checks the first and forwards both. A debug log line records a request body containing a secret, and the logs go to a third-party service. Each time, the code worked; the mistake was in deciding **what to trust, and where**.

So before writing the gateway, you'll draw where trust changes hands (the **trust boundaries**), decide what's allowed to cross each one, and then write the two small pieces every later lesson depends on: a decoder that accepts only what you allow, and a policy that decides who may do what.

## The mental model

~~~text
client key + cert ── mTLS ── gateway
                               ├── coarse status log
                               └── owner-only directory ── metad /command ── klog
CA signer ── issues certificates, with the signing key stored outside the serving process
~~~

| Boundary | Data crossing | Rule |
|---|---|---|
| Client → gateway | Certificate identity, operation, key, optional value | Verify the certificate and authorize the decoded operation. |
| Gateway → peer | Canonical, bounded metadata read or write | Use a configured socket and the single allowed upstream path. |
| Gateway → log | HTTP outcome code | Keep request fields and keys out of the log. |
| Peer → disk | Replicated command and state | Access to the service and its private files carries trust. |

Two words that are easy to blur, and must not be:

- **Authentication** answers "who is this?" Here, the client's certificate, signed by a CA the gateway trusts, proves its identity (lesson 03).
- **Authorization** answers "may this identity do this?" A policy in the gateway's own code maps each identity to the operations it's granted.

A valid certificate is never permission on its own. And nothing in the request **body** is evidence of identity, because the client wrote it.

## The pattern

**Decide trust at the boundary, from evidence the caller can't forge.** Take identity only from the verified certificate. Decode the request into a small canonical form, rejecting anything you didn't explicitly allow. Check the identity's permission for that decoded operation **before** anything is forwarded. When in doubt, deny.

## Threats and checks

**STRIDE** is a checklist for thinking up threats at each boundary: **S**poofing (pretending to be someone), **T**ampering (changing data), **R**epudiation (denying having done something), **I**nformation disclosure (leaking data), **D**enial of service (making it unavailable) and **E**levation of privilege (doing more than you're allowed). For each threat you take seriously, record the control and the observation that shows the control working. A control you can't observe is a hope.

| Threat | Control and evidence |
|---|---|
| An unknown client claims a reader identity | The gateway verifies the certificate chain. The live check uses a separately issued laboratory certificate and observes a TLS rejection. |
| A reader tries to change metadata | Authorize the decoded operation before forwarding. Check HTTP 403 and verify that the peer received no request in the handler test. |
| Diagnostics disclose request data | The gateway emits only the outcome code for a command. Repeat a synthetic request and scan the captured outputs. |
| A dead upstream makes client commands unavailable | Bound the request and make the external probe count the failure. Record a game-day recovery. |
| An operator needs an audit trail | The lab retains outcome and incident timestamps. A deployment that needs attribution would also need a durable audit design with an explicit data-retention policy. |

The lab assumes a dedicated account controls the private socket directory. Other code running as that account shares the local trust boundary: the gateway protects the sockets from the network, not from software on the same account.

## Build it

### Step 1: Why the decoder must be strict

Before writing the real decoder, see what Go's JSON decoder does by default with fields you didn't expect, and with more data than one object. In a scratch directory outside your project (`mkdir -p ~/scratch/jsondemo && cd ~/scratch/jsondemo && go mod init jsondemo`), create `main.go`:

~~~go
package main

import (
	"encoding/json"
	"fmt"
	"strings"
)

type Command struct {
	Op, Key, Value string
}

func main() {
	input := `{"Op":"put","Key":"mode","Value":"drain","Role":"writer"}`

	var loose Command
	err := json.NewDecoder(strings.NewReader(input)).Decode(&loose)
	fmt.Printf("default decoder: %+v, error: %v\n", loose, err)

	var strict Command
	d := json.NewDecoder(strings.NewReader(input))
	d.DisallowUnknownFields()
	err = d.Decode(&strict)
	fmt.Printf("strict decoder:  error: %v\n", err)

	two := `{"Op":"get","Key":"mode"} {"Op":"put","Key":"mode","Value":"x"}`
	d = json.NewDecoder(strings.NewReader(two))
	var first Command
	err = d.Decode(&first)
	fmt.Printf("first object: %+v, error: %v (the second is still unread)\n", first, err)
}
~~~

~~~bash
go run .
~~~

~~~text
default decoder: {Op:put Key:mode Value:drain}, error: <nil>
strict decoder:  error: json: unknown field "Role"
first object: {Op:get Key:mode Value:}, error: <nil> (the second is still unread)
~~~

- By default, Go **silently ignores** fields it doesn't know. The client's `"Role":"writer"` vanished without an error. That's harmless today, but the day someone adds a `Role` field to `Command` "for convenience", the gateway starts believing clients about their own role. `DisallowUnknownFields` makes an unexpected field an error instead.
- `Decode` reads **one** JSON value and stops. The second object, a `put`, is still sitting in the input. A gateway that checks the first object and then forwards the raw body would forward a write it never authorized. The real decoder checks that nothing follows the first object.

### Step 2: Decode, identify, authorize

**Your turn.** Create `internal/edge/policy.go` in package `edge` with:

- `Command{Op, Key, Value string}` and `const CommandLimit = 4096` (the most bytes the gateway reads of a request body; lesson 04 uses it);
- `Decode(io.Reader) (Command, error)`: exactly one JSON object, no unknown fields, a key of 1 to 128 bytes, a value of at most 512, `Op` either `get` or `put`, and no value on a `get`;
- `Principal(*tls.ConnectionState) string`: the client's identity, taken only from a **verified** certificate chain, as the certificate's single URI name (lesson 03 issues certificates with names like `urn:switchyard:reader`), or `""` if there isn't exactly one;
- `allowed(identity, operation string) bool`: a reader may `get`; a writer may `get` and `put`; anyone else, nothing.

<details>
<summary>Hint 1</summary>

After the first `d.Decode(&c)`, call `d.Decode(&struct{}{})` again: it returns `io.EOF` only if nothing but whitespace remains.

</details>

<details>
<summary>Hint 2</summary>

`tls.ConnectionState` has two lists. `PeerCertificates` is what the client **sent**; `VerifiedChains` is what Go TLS **checked** against your trusted CA, starting from the client's own certificate (the **leaf**). Use only `VerifiedChains[0][0]`, and its `URIs` field. For the policy, a `switch` on the identity with a `default: return false` makes "unknown" mean "denied" without listing every case.

</details>

<details>
<summary>The answer</summary>

Create `internal/edge/policy.go`.

<!-- file: internal/edge/policy.go -->
~~~go
// Package edge implements the metadata gateway's client boundary.
package edge

import (
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
)

const CommandLimit = 4096

type Command struct {
	Op, Key, Value string
}

func Principal(state *tls.ConnectionState) string {
	if state == nil || len(state.VerifiedChains) == 0 || len(state.VerifiedChains[0]) == 0 {
		return ""
	}
	names := state.VerifiedChains[0][0].URIs
	if len(names) != 1 {
		return ""
	}
	return names[0].String()
}

func allowed(identity, operation string) bool {
	switch identity {
	case "urn:switchyard:reader":
		return operation == "get"
	case "urn:switchyard:writer":
		return operation == "get" || operation == "put"
	default:
		return false
	}
}

func Decode(input io.Reader) (Command, error) {
	var c Command
	d := json.NewDecoder(input)
	d.DisallowUnknownFields()
	if err := d.Decode(&c); err != nil {
		return Command{}, err
	}
	if d.Decode(&struct{}{}) != io.EOF {
		return Command{}, errors.New("expected a single JSON object")
	}
	if c.Key == "" || len(c.Key) > 128 || len(c.Value) > 512 ||
		(c.Op != "get" && c.Op != "put") || (c.Op == "get" && c.Value != "") {
		return Command{}, errors.New("unsupported metadata command")
	}
	return c, nil
}
~~~

</details>

Read the three functions as the three decisions of the pattern:

- **`Decode` decides what a request can be.** Everything outside the allowlist is an error: unknown fields, a second value, operations other than `get` and `put`, empty or oversized keys and values, a `get` carrying a value. The result, a `Command`, is the **canonical** form: lesson 04 builds the upstream request from it, never from the client's raw bytes.
- **`Principal` decides who the client is.** It reads the identity only from `VerifiedChains`. If the handshake didn't verify a chain, there's no identity, however convincing the certificate the client sent. More than one URI name is ambiguous, so it's no identity either.
- **`allowed` decides what that identity may do.** It's a small, explicit table in code, with `default: return false`. An identity nobody thought about gets nothing. It's lowercase, so only this package can call it: the gateway handler (lesson 04) is the one place it's used.

### Step 3: Test the table, including the denials

The policy is only as good as its tests, and the tests that matter most are the **denials**. A test that only checks "the writer may put" passes against a policy that allows everyone everything (lesson 06 comes back to exactly this). Create `internal/edge/policy_test.go`:

<!-- file: internal/edge/policy_test.go -->
~~~go
package edge

import (
	"crypto/tls"
	"crypto/x509"
	"net/url"
	"strings"
	"testing"
)

func TestPolicy(t *testing.T) {
	for _, x := range []struct {
		role, operation string
		want            bool
	}{
		{"reader", "get", true}, {"reader", "put", false},
		{"writer", "get", true}, {"writer", "put", true},
		{"writer", "renew", false}, {"unknown", "get", false},
	} {
		if got := allowed("urn:switchyard:"+x.role, x.operation); got != x.want {
			t.Errorf("%s %s = %t; want %t", x.role, x.operation, got, x.want)
		}
	}
}

func TestIdentityRequiresAVerifiedLeaf(t *testing.T) {
	name, err := url.Parse("urn:switchyard:reader")
	if err != nil {
		t.Fatal(err)
	}
	leaf := &x509.Certificate{URIs: []*url.URL{name}}
	state := &tls.ConnectionState{PeerCertificates: []*x509.Certificate{leaf}}
	if Principal(state) != "" {
		t.Fatal("used an unverified leaf")
	}
	state.VerifiedChains = [][]*x509.Certificate{{leaf}}
	if Principal(state) != name.String() {
		t.Fatal("verified identity was ignored")
	}
	leaf.URIs = append(leaf.URIs, name)
	if Principal(state) != "" {
		t.Fatal("accepted ambiguous identity")
	}
}

func TestDecode(t *testing.T) {
	for _, invalid := range []string{
		"", "null", "{", "{\"Op\":\"renew\",\"Key\":\"x\"}",
		"{\"Op\":\"get\",\"Key\":\"x\",\"Value\":\"ignored\"}",
		"{\"Op\":\"put\",\"Key\":\"x\",\"Owner\":\"ignored\"}",
		"{\"Op\":\"get\",\"Key\":\"x\"} {}",
	} {
		if _, err := Decode(strings.NewReader(invalid)); err == nil {
			t.Errorf("accepted %q", invalid)
		}
	}
	if _, err := Decode(strings.NewReader("{\"Op\":\"get\",\"Key\":\"x\"}")); err != nil {
		t.Fatal(err)
	}
}
~~~

- `TestPolicy` is a **table test**: each row is a role, an operation and the expected answer, and one loop checks them all. Each role has a permitted row **and** a denied row, and there's an unknown role and an unknown operation.
- `TestIdentityRequiresAVerifiedLeaf` builds a `tls.ConnectionState` by hand. A certificate in `PeerCertificates` alone gives no identity; the same certificate in `VerifiedChains` does; and with two URI names, it doesn't again.
- `TestDecode` lists inputs that must be rejected, each one a threat from step 1 (a smuggled second object, an unknown field, a `get` with a value), and one input that must be accepted.

~~~bash
go test -race -count=1 -v ./internal/edge
~~~

<!-- run: go test -race -count=1 -v ./internal/edge -->

~~~text
=== RUN   TestPolicy
--- PASS: TestPolicy (0.00s)
=== RUN   TestIdentityRequiresAVerifiedLeaf
--- PASS: TestIdentityRequiresAVerifiedLeaf (0.00s)
=== RUN   TestDecode
--- PASS: TestDecode (0.00s)
PASS
ok  	switchyard/metad/internal/edge	1.028s
~~~

[Captured output](../evidence/02-policy.txt)

### Step 4: Break the policy, and see the table catch it

In a scratch copy of the project, make the easiest mistake there is: let readers `put` too.

~~~go
	case "urn:switchyard:reader":
		return operation == "get" || operation == "put"
~~~

~~~bash
go test -count=1 -run TestPolicy ./internal/edge
~~~

~~~text
--- FAIL: TestPolicy (0.00s)
    policy_test.go:21: reader put = true; want false
FAIL
FAIL	switchyard/metad/internal/edge	0.006s
FAIL
~~~

The `{"reader", "put", false}` row caught it, and the failure says exactly which grant is wrong. Without that row, every test would still pass, and every reader could change Switchyard's metadata.

## Check it

1. Where should the check for a reader's proposed `put` happen: in the client, in the gateway before forwarding, or in `metad`? Why that one?
2. A client sends `{"Op":"get","Key":"mode"}` with a valid **reader** certificate, followed by `{"Op":"put","Key":"mode","Value":"x"}` in the same body. Trace what `Decode` returns, and what reaches `metad`.
3. Why does `Principal` ignore `PeerCertificates`, when that's where the client's certificate is?

<details>
<summary>Answers</summary>

1. In the gateway, after decoding and before any connection to the peer. The client can't be trusted to check itself, and `metad` can't tell a reader from a writer: it trusts anyone with socket access. The gateway is the only place that knows both the verified identity and the decoded operation.
2. `Decode` reads the `get`, then finds another value instead of `io.EOF`, and returns the error "expected a single JSON object". Nothing reaches `metad`: the request is rejected as a whole.
3. `PeerCertificates` is whatever the client sent. On a connection that didn't require verification, it could be any certificate, made by anyone. `VerifiedChains` exists only if Go checked the chain against the trusted CA, so only that is evidence.

</details>

This proves the decoder rejects every shape of request it wasn't designed for, and that the policy denies by default with each grant tested both ways. It doesn't prove the certificates are what they claim: there are no certificates yet. Lesson 03 issues them and requires them at the TLS handshake.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| A test with an extra JSON field passes | `DisallowUnknownFields` wasn't called before `Decode` | Call it on the decoder first |
| Two concatenated objects are accepted | No check that the input ended | Decode again and require `io.EOF` |
| `Principal` returns an identity for a hand-built state with no verified chain | It reads `PeerCertificates` | Read only `VerifiedChains[0][0]` |
| A new role gets access nobody granted | The policy defaults to allow | `default: return false`, and add a denied row for the new role |
| `undefined: allowed` from another package | It's unexported, on purpose | Only the gateway in this package should call it |

Read more: [OWASP Threat Modeling Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Threat_Modeling_Cheat_Sheet.html) (STRIDE), and the Go documentation for [`encoding/json.Decoder`](https://pkg.go.dev/encoding/json#Decoder) and [`tls.ConnectionState`](https://pkg.go.dev/crypto/tls#ConnectionState).
