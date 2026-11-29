# 04 Limit what the gateway can read and record

> Module: Shipping safely · Time: ~7 h · Builds on: 03

## The problem

A gateway is a door, and every door widens who can reach what's behind it. The design questions are about everything the gateway touches besides the happy path:

- **What it forwards.** If it passes the client's raw bytes upstream, then everything lesson 02's decoder rejected can still arrive, and `metad` trusts its callers.
- **How much it accepts.** A client that sends a 2 GB body, or never finishes sending it, can exhaust the gateway's memory or connections.
- **What it logs.** Logs are copied, shipped to other systems, kept for months and read by people who'd never be allowed to read the data. A debug line with a request body is a data leak with a long life.
- **What it can read on its own machine.** Its key, its config, the socket to `metad`. If those are readable by other accounts, the network boundary doesn't matter.

This lesson builds the gateway with each of those decisions made explicitly, then runs it for real against a stand-in `metad` and checks every one from the outside.

## The mental model

~~~text
 client ──mTLS──▶ gateway handler (POST /command)
                    1. read at most 4 KiB            → otherwise 400
                    2. Decode into a Command         → otherwise 400
                    3. allowed(identity, op)?        → otherwise 403, nothing forwarded
                    4. build a NEW request from the Command, fixed path /command,
                       750 ms deadline, over the private Unix socket
                    5. read at most 4 KiB back, must decode as Metadata → otherwise 503
                    6. log: "command status=NNN" and nothing else
                                     │
                     private dir (0700) ── metad.sock ── metad
~~~

## The pattern

**Rebuild, bound and say nothing.** Forward a request you constructed from the decoded command, never the client's bytes. Put a size limit and a deadline on every read and every upstream call. Authorize before you dial. Log outcomes, not contents. Refuse to start if your key or your upstream socket is reachable by anyone else.

The value stored through the gateway is **meant** to be persisted: Raft writes it to `klog`, so it's part of the data inventory from lesson 02. The checks in this lesson cover the gateway's own outputs, its log and its responses, for a synthetic **canary** value: a string you plant on purpose and then search for where it mustn't appear.

## Build it

### Step 1: Forward a permitted command

**Your turn.** Create `internal/edge/gateway.go` with a handler for `POST /command` that follows the drawing: steps 1 to 6, in that order. Reply 400 for a bad request, 403 for a forbidden one, and 503 for any upstream failure. Log exactly one line per request, `command status=NNN`.

<details>
<summary>Hint 1</summary>

`http.MaxBytesReader(w, r.Body, CommandLimit)` makes reads past the limit fail, so `Decode` returns an error. A `defer` that logs `status` lets every return path log exactly once: set `status` before each `return`.

</details>

<details>
<summary>Hint 2</summary>

For the upstream, `json.Marshal(c)` gives the canonical body. `http.NewRequestWithContext` with a `context.WithTimeout` gives it a deadline. The URL's host (`http://metad/...`) is never resolved, because a custom transport whose `DialContext` always dials the Unix socket decides where the connection goes.

</details>

<details>
<summary>The answer</summary>

Create `internal/edge/gateway.go`.

<!-- file: internal/edge/gateway.go -->
~~~go
package edge

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	"time"
)

const ResponseLimit = 4096

type Metadata struct {
	Found bool   `json:"found"`
	Value string `json:"value,omitempty"`
}

func UnixTransport(path string) *http.Transport {
	return &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", path)
		},
	}
}

func Gateway(client *http.Client, logger *log.Logger) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /command", func(w http.ResponseWriter, r *http.Request) {
		status := http.StatusBadRequest
		defer func() { logger.Printf("command status=%d", status) }()
		c, err := Decode(http.MaxBytesReader(w, r.Body, CommandLimit))
		if err != nil {
			http.Error(w, "invalid command", status)
			return
		}
		if !allowed(Principal(r.TLS), c.Op) {
			status = http.StatusForbidden
			http.Error(w, "command forbidden", status)
			return
		}
		status = http.StatusServiceUnavailable
		body, _ := json.Marshal(c)
		ctx, cancel := context.WithTimeout(r.Context(), 750*time.Millisecond)
		defer cancel()
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, "http://metad/command", bytes.NewReader(body))
		if err != nil {
			http.Error(w, "upstream unavailable", status)
			return
		}
		req.Header.Set("Content-Type", "application/json")
		res, err := client.Do(req)
		if err != nil {
			http.Error(w, "upstream unavailable", status)
			return
		}
		defer res.Body.Close()
		raw, err := io.ReadAll(io.LimitReader(res.Body, ResponseLimit+1))
		var value *Metadata
		if res.StatusCode != http.StatusOK || err != nil || len(raw) > ResponseLimit ||
			json.Unmarshal(raw, &value) != nil || value == nil {
			http.Error(w, "upstream unavailable", status)
			return
		}
		status = http.StatusOK
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(value)
	})
	return mux
}
~~~

</details>

What each piece buys you:

- `UnixTransport` returns an HTTP transport that ignores the URL's host and always dials one Unix socket. There's no way for a request to choose where it goes.
- The handler's order is the security property. `Decode` runs first, so nothing malformed reaches the policy. `allowed` runs second, so a forbidden command never causes a connection to `metad`. Only then is an upstream request **built** from `c`: re-encoded with `json.Marshal`, sent to the fixed path `/command`. The client's original bytes go nowhere.
- `context.WithTimeout(r.Context(), 750*time.Millisecond)` bounds the upstream call. It's derived from the client's request context, so it's also cancelled if the client disconnects (Core 01).
- The response from `metad` is distrusted too: at most 4 KiB, status 200, and it must decode into `Metadata`, or the client gets 503. A misbehaving upstream can't push arbitrary data through the gateway.
- The `defer` logs `command status=NNN`. No key, no value, no identity: an operator can count outcomes, and the log has nothing worth stealing.

### Step 2: Start, serve and stop

Create `cmd/ship-gateway/main.go`:

<!-- file: cmd/ship-gateway/main.go -->
~~~go
package main

import (
	"context"
	"crypto/tls"
	"errors"
	"flag"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"switchyard/metad/internal/edge"
)

func run() error {
	listen := flag.String("listen", "127.0.0.1:0", "gateway address")
	upstream := flag.String("upstream", "", "private metad socket")
	ca := flag.String("ca", "", "client trust root PEM")
	cert := flag.String("cert", "", "gateway certificate PEM")
	key := flag.String("key", "", "gateway private key PEM")
	flag.Parse()

	if err := edge.CheckSocketPath(*upstream); err != nil {
		return err
	}
	cfg, err := edge.TLSConfig(*ca, *cert, *key, true)
	if err != nil {
		return err
	}
	listener, err := net.Listen("tcp", *listen)
	if err != nil {
		return err
	}
	defer listener.Close()
	transport := edge.UnixTransport(*upstream)
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}}
	server := &http.Server{
		Handler: edge.Gateway(client, log.Default()), ReadTimeout: time.Second,
		WriteTimeout: 2 * time.Second, IdleTimeout: 3 * time.Second,
		ErrorLog: log.New(io.Discard, "", 0),
	}
	log.Printf("listen=%s", listener.Addr())
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	done := make(chan error, 1)
	go func() { done <- server.Serve(tls.NewListener(listener, cfg)) }()
	select {
	case err = <-done:
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 2*time.Second)
		defer cancel()
		if err := server.Shutdown(drain); err != nil {
			server.Close()
			return err
		}
		err = <-done
	}
	if errors.Is(err, http.ErrServerClosed) {
		return nil
	}
	return err
}

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	if err := run(); err != nil {
		log.Fatal(err)
	}
}
~~~

- Before listening at all, it runs `CheckSocketPath` and `TLSConfig` from lesson 03, so a world-readable key or a shared socket directory stops it at startup, with an error, rather than becoming a risk in production.
- `tls.NewListener(listener, cfg)` wraps the TCP listener so every connection is a TLS connection with lesson 03's client-certificate requirement. HTTP never sees an unauthenticated connection.
- `ReadTimeout`, `WriteTimeout` and `IdleTimeout` bound slow clients: one that trickles its request a byte a second is cut off after a second.
- `ErrorLog: log.New(io.Discard, "", 0)` silences the server's own error log. It would print one line per failed TLS handshake, and anyone on the network could fill the log, and the disk behind it, just by connecting without a certificate.
- `CheckRedirect` returning `http.ErrUseLastResponse` means the gateway never follows a redirect from upstream to somewhere else.
- SIGTERM starts a graceful shutdown with a 2-second budget, as in Core 01, so a restart in lesson 07 doesn't cut off requests mid-flight.

### Step 3: Test the boundary without a network

Create `internal/edge/gateway_test.go`:

<!-- file: internal/edge/gateway_test.go -->
~~~go
package edge

import (
	"bytes"
	"crypto/tls"
	"crypto/x509"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type transportFunc func(*http.Request) (*http.Response, error)

func (fn transportFunc) RoundTrip(r *http.Request) (*http.Response, error) { return fn(r) }

func TestGatewayBoundary(t *testing.T) {
	var logs bytes.Buffer
	forwards := 0
	upstream := &http.Client{Transport: transportFunc(func(r *http.Request) (*http.Response, error) {
		forwards++
		c, err := Decode(r.Body)
		if err != nil || r.URL.Path != "/command" || c.Value != "test-canary" || c.Op != "put" {
			t.Fatal("wrong upstream request", c, err)
		}
		return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(
			`{"found":true,"value":"test-canary"}`,
		))}, nil
	})}
	handler := Gateway(upstream, log.New(&logs, "", 0))
	for _, x := range []struct {
		role string
		want int
	}{{"reader", 403}, {"writer", 200}} {
		r := httptest.NewRequest("POST", "/command", strings.NewReader(
			`{"Op":"put","Key":"test-key","Value":"test-canary"}`,
		))
		name, err := url.Parse("urn:switchyard:" + x.role)
		if err != nil {
			t.Fatal(err)
		}
		r.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{{URIs: []*url.URL{name}}}}}
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, r)
		if w.Code != x.want {
			t.Fatalf("%s got %d; want %d", x.role, w.Code, x.want)
		}
	}
	if forwards != 1 || strings.Contains(logs.String(), "test-canary") || strings.Contains(logs.String(), "test-key") {
		t.Fatalf("forwards=%d logs=%q", forwards, logs.String())
	}
	t.Log("only the writer reached the upstream; the log omitted the key and value")
}

func TestPrivatePaths(t *testing.T) {
	dir := t.TempDir()
	if err := os.Chmod(dir, 0755); err != nil {
		t.Fatal(err)
	}
	if CheckSocketPath(filepath.Join(dir, "metad.sock")) == nil {
		t.Fatal("accepted group-readable socket directory")
	}
	if err := os.Chmod(dir, 0700); err != nil {
		t.Fatal(err)
	}
	if err := CheckSocketPath(filepath.Join(dir, "metad.sock")); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "key.pem")
	if err := os.WriteFile(path, []byte("fixture"), 0644); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err := loadPair("unused", path); err == nil || !strings.Contains(err.Error(), "owner-restricted") {
		t.Fatal("did not refuse shared key permissions", err)
	}
	t.Log("shared upstream directory and readable private key were both rejected")
}
~~~

- `transportFunc` is a fake upstream: a function that plays the part of `metad`, counts every request that reaches it, and checks each one is the canonical command.
- `httptest.NewRequest` builds requests and sets `r.TLS` by hand to a verified chain naming the reader or the writer, so the handler sees exactly the identity the test chooses.
- The test sends the same write as both roles, then checks three things at once: the reader got 403 and the writer 200; the upstream was reached **exactly once**; and the log contains neither the canary value nor the key.
- `TestPrivatePaths` makes a socket directory with mode 755 and a key file with mode 644, and checks both are refused.

~~~bash
go vet ./internal/edge ./cmd/ship-gateway && go test -race -count=1 -run '^Test' -v ./internal/edge
~~~

<!-- run: go vet ./internal/edge ./cmd/ship-gateway && go test -race -count=1 -run '^Test' -v ./internal/edge -->

~~~text
=== RUN   TestGatewayBoundary
    gateway_test.go:57: only the writer reached the upstream; the log omitted the key and value
--- PASS: TestGatewayBoundary (0.00s)
=== RUN   TestPrivatePaths
    gateway_test.go:84: shared upstream directory and readable private key were both rejected
--- PASS: TestPrivatePaths (0.00s)
=== RUN   TestPolicy
--- PASS: TestPolicy (0.00s)
=== RUN   TestIdentityRequiresAVerifiedLeaf
--- PASS: TestIdentityRequiresAVerifiedLeaf (0.00s)
=== RUN   TestDecode
--- PASS: TestDecode (0.00s)
PASS
ok  	switchyard/metad/internal/edge	1.027s
~~~

### Step 4: Run it for real, against a stand-in upstream

Unit tests check the handler. Now check the running program, from outside, the way a client would. You need something on a Unix socket that answers like `metad`. Save this small stand-in as `~/scratch/fake_metad.py`. It records every command it receives in a file, and answers a `get` with a canary value:

~~~python
import http.server, json, os, socketserver, sys
path = sys.argv[1]
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        with open(sys.argv[2], "a") as seen:
            seen.write(body.decode() + "\n")
        command = json.loads(body)
        reply = json.dumps({"found": True, "value": "canary-7f3a"} if command["Op"] == "get" else {"found": True}).encode()
        self.send_response(200); self.send_header("Content-Length", str(len(reply))); self.end_headers(); self.wfile.write(reply)
    def log_message(self, *args): pass
class Server(socketserver.UnixStreamServer):
    def get_request(self):
        request, _ = super().get_request(); return request, ("local", 0)
Server(path, Handler).serve_forever()
~~~

Then start both, with certificates from lesson 03, and send one request per case:

~~~bash
go build -o /tmp/ship-gateway ./cmd/ship-gateway
lab=~/scratch/l04 && mkdir -p "$lab" && bash ops/pki.sh "$lab/certs" > /dev/null 2>&1
mkdir -m 700 "$lab/run"
python3 ~/scratch/fake_metad.py "$lab/run/metad.sock" "$lab/seen.log" &
c="$lab/certs"
/tmp/ship-gateway -listen 127.0.0.1:8443 -upstream "$lab/run/metad.sock" \
  -ca $c/ca.crt -cert $c/gateway.crt -key $c/gateway.key 2> "$lab/gateway.log" &
call() { curl -sS --cacert $c/ca.crt --cert $c/$1.crt --key $c/$1.key \
  https://127.0.0.1:8443/command -d "$2" -w '  -> HTTP %{http_code}\n'; }
call reader '{"Op":"get","Key":"mode"}'
call reader '{"Op":"put","Key":"mode","Value":"canary-7f3a"}'
call writer '{"Op":"put","Key":"mode","Value":"canary-7f3a"}'
call writer '{"Op":"put","Key":"mode","Value":"x","Role":"admin"}'
call writer "{\"Op\":\"put\",\"Key\":\"mode\",\"Value\":\"$(head -c 5000 /dev/zero | tr '\0' a)\"}"
cat "$lab/seen.log"
cat "$lab/gateway.log"
grep -c canary-7f3a "$lab/gateway.log"
~~~

~~~text
{"found":true,"value":"canary-7f3a"}
  -> HTTP 200
command forbidden
  -> HTTP 403
{"found":true}
  -> HTTP 200
invalid command
  -> HTTP 400
invalid command
  -> HTTP 400
{"Op":"get","Key":"mode","Value":""}
{"Op":"put","Key":"mode","Value":"canary-7f3a"}
listen=127.0.0.1:8443
command status=200
command status=403
command status=200
command status=400
command status=400
0
~~~

(Timestamps trimmed from the log.) Now check every boundary against the evidence, not against the code:

- **Authorization:** the reader's `put` got 403, and `seen.log` shows the upstream received exactly two commands, the reader's `get` and the writer's `put`. The forbidden one never left the gateway.
- **Canonical forwarding:** the `get` arrived as `{"Op":"get","Key":"mode","Value":""}`, re-encoded by the gateway, not the client's text.
- **Strict input:** the smuggled `"Role":"admin"` and the 5,000-byte body (over the 4 KiB limit) both got 400 and never reached upstream.
- **Logging:** one line per request, status only. The canary appears **0** times in the log, though it passed through the gateway in both directions.

### Step 5: Failures and refusals

Stop the stand-in `metad` (`kill %1`) and repeat the reader's `get`. Then stop the gateway with SIGTERM, and try to start it with a key anyone can read, and with a socket in a shared directory:

~~~bash
kill %1; call reader '{"Op":"get","Key":"mode"}'
kill %2; wait %2; echo "gateway exit after SIGTERM: $?"
cp $c/gateway.key "$lab/loose.key" && chmod 644 "$lab/loose.key"
/tmp/ship-gateway -upstream "$lab/run/metad.sock" -ca $c/ca.crt -cert $c/gateway.crt -key "$lab/loose.key"
mkdir -m 755 "$lab/shared"
/tmp/ship-gateway -upstream "$lab/shared/metad.sock" -ca $c/ca.crt -cert $c/gateway.crt -key $c/gateway.key
~~~

~~~text
upstream unavailable
  -> HTTP 503
gateway exit after SIGTERM: 0
private key requires a small, owner-restricted regular file
upstream socket requires a private directory
~~~

With `metad` gone, the gateway still accepts TLS connections and answers, but with 503. Hold on to that: it's exactly the failure lesson 07's game day starts from, and why a "the process is up" check would miss it. SIGTERM shut the gateway down cleanly (exit 0). And both unsafe configurations were refused at startup, before a single connection was accepted. [Captured output](../evidence/04-boundary.txt)

## Check it

1. Which assumptions must hold for the 0700 socket directory to be an effective boundary?
2. A teammate adds `logger.Printf("command %s %s status=%d", c.Op, c.Key, status)` "to help debugging". What's the harm, given keys aren't secret values?
3. Why does the gateway re-encode the `Command` with `json.Marshal` instead of forwarding `r.Body`, when `Decode` has already checked it?

<details>
<summary>Answers</summary>

1. Only the gateway's account (and root) can enter the directory; no other process runs as that account; and `metad` itself creates its socket inside that directory and nowhere more open. If any of those fails, someone can talk to `metad` directly and skip the gateway.
2. Keys often carry meaning: a tenant name, a user ID, a feature in development. Once in logs, they're copied to wherever logs go and kept as long as logs are kept. And it sets the precedent: the next line logs values. The test that greps for the canary is there to catch this.
3. Because `Decode` checked what Go **parsed**, and that's not necessarily all the bytes contained. Forwarding the raw body would forward whatever `metad`'s parser makes of them, which might differ (duplicate keys, odd encodings). Re-encoding means `metad` receives exactly the command that was authorized.

</details>

This proves the running gateway forwards only authorized, canonical commands, bounds its inputs, keeps the canary out of its log, and refuses to start insecurely. It doesn't prove anything about clients' experience over time: an outage looked like 503s here, but nobody was watching. Lesson 05 adds the watcher.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| `upstream socket requires a private directory` | The socket's directory is readable or writable by others | `mkdir -m 700` the directory, owned by the gateway's account |
| `private key requires a small, owner-restricted regular file` | The key is group- or world-readable | `chmod 600` the key |
| `upstream unavailable` (503) on every request | `metad` isn't running, or the socket path is wrong | Check the path you passed to `-upstream`, and that something listens there |
| `invalid command` (400) for a request that looks right | An extra field, a `get` with a value, or more than 4 KiB | Send exactly `Op`, `Key` and (for `put`) `Value` |
| `command forbidden` (403) | The identity isn't granted that operation | Use the writer's certificate for `put` |
| A key or value appears in the gateway log | A log line was added with request fields | Log status only; the canary test should fail first |

Read more: [OWASP Logging Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html), and the Go documentation for [`http.MaxBytesReader`](https://pkg.go.dev/net/http#MaxBytesReader) and [`http.Server`](https://pkg.go.dev/net/http#Server) timeouts.
