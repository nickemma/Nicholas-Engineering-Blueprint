# 04 Give each Raft peer a stable identity

> Shared unit: Kubernetes and delivery · Time: ~7 h · Builds on: 03

## The problem

PostgreSQL needed one thing to survive a replacement: its disk. A Raft voter needs more. In Core 07, each of the three metadata peers had:

- a **fixed ID**, 1, 2 or 3, which every vote, every log entry and every message refers to;
- **its own log** on disk, which it must find again after a restart: a voter that comes back with someone else's log, or an empty one while claiming to have voted, breaks Raft's safety rules;
- a way to **reach each other peer**, which in Core 07 was a set of Unix sockets on one machine.

On Kubernetes, Pods are interchangeable and get new addresses; Unix sockets don't cross from one Pod to another; and the network between Pods is shared with everything else in the cluster. So each voter needs a stable name that maps to its ID, a claim that follows that name, and an authenticated network hop for Raft messages, one that a different workload in the cluster can't use to inject votes.

And Core 07's Go and Rust code shouldn't have to change for any of it.

## The mental model

~~~text
Pod metadata-1 (voter ID 2)
 ├─ metad ──writes──▶ /run/meta/private/to-1.sock, to-3.sock      (Core 07, unchanged)
 │   ▲ reads /run/meta/private/local.sock
 ├─ peer-bridge: listens on to-1.sock, to-3.sock ──TLS──▶ metadata-0…:9443, metadata-2…:9443
 │               listens on :9443 (TLS, client certificate required) ──▶ local.sock
 ├─ gateway (Core 08): clients ──mTLS :8443──▶ local.sock
 └─ claim wal-metadata-1 ──▶ /data/raft.klog

StatefulSet ordinal 1 ──▶ hostname metadata-1 ──▶ voter ID 2, certificate 1.crt, claim wal-metadata-1
~~~

Each Pod has three containers that share a private directory of Unix sockets. `metad` still talks only to sockets. The **peer bridge** carries what it writes to another Pod over TLS, and delivers what arrives from other Pods to the local socket, but only after checking who sent it.

A **headless Service** (one with no cluster IP) gives each Pod of a StatefulSet its own DNS name: `metadata-0.metadata.delivery-steps.svc.cluster.local`, and so on. The name follows the ordinal, not the Pod: a replacement `metadata-1` gets the same name, the same ID, the same certificate and the same claim.

## The pattern

**Derive identity from the StatefulSet ordinal, and verify it cryptographically on every message.** The ordinal picks the voter ID, the certificate and the claim. A separate certificate authority for peers, with each peer's ID signed into its certificate, lets the receiving bridge check that the certificate presented and the sender named in the message agree. Keep the client path (the gateway, with its own CA) and the peer path apart, so a client certificate can never pass as a peer.

## Build it

### Step 1: Check a message's sender and target

The bridge is one Go program. Create `delivery/cmd/peer-bridge/main.go`, starting with identity:

<!-- file: delivery/cmd/peer-bridge/main.go -->
~~~go
package main

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"time"
)

const maxBody = 256 << 10

type envelope struct{ From, To int }

func identity(id int) string { return fmt.Sprintf("urn:switchyard:peer:%d", id) }

func verified(c *tls.ConnectionState, id int) bool {
	if c == nil || len(c.VerifiedChains) == 0 || len(c.VerifiedChains[0]) == 0 {
		return false
	}
	uris := c.VerifiedChains[0][0].URIs
	return len(uris) == 1 && uris[0].String() == identity(id)
}
~~~

- `maxBody` caps a Raft message at 256 KiB.
- `envelope` reads just two fields of a Raft message: who it's from and who it's for. The rest is passed through untouched.
- `identity(2)` is `urn:switchyard:peer:2`, the URI that lesson 03's script signed into peer 2's certificate.
- `verified` looks at the TLS connection's **verified chain**: the client certificate Go has already checked against the peer CA. It accepts only if that certificate carries exactly one URI, equal to the claimed peer's. A missing certificate, or one for a different peer, is refused.

### Step 2: The relay

Append the handler that every bridge listener uses:

<!-- append: delivery/cmd/peer-bridge/main.go -->
~~~go
func relay(client *http.Client, endpoint string, sender, receiver int, remote bool) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("POST /raft", func(w http.ResponseWriter, r *http.Request) {
		p, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxBody))
		var e envelope
		if err != nil || json.Unmarshal(p, &e) != nil || e.From < 1 || e.From > 3 ||
			e.From == e.To || e.To != receiver || (sender != 0 && sender != e.From) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if remote && !verified(r.TLS, e.From) {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		q, err := http.NewRequestWithContext(r.Context(), http.MethodPost, endpoint, bytes.NewReader(p))
		if err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		q.Header.Set("Content-Type", "application/json")
		res, err := client.Do(q)
		if err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		defer res.Body.Close()
		io.Copy(io.Discard, io.LimitReader(res.Body, 4096))
		w.WriteHeader(res.StatusCode)
	})
	return mux
}
~~~

`relay` accepts one route, `POST /raft`, and forwards a valid message to one fixed `endpoint`. Before forwarding it checks, in order:

1. The body is at most 256 KiB and parses as an envelope.
2. `From` is a real peer (1–3), isn't sending to itself, and `To` is this listener's `receiver`.
3. For an outbound socket (`sender` set), the message must claim to be from this Pod's own peer: `metad` can't make the bridge send in another voter's name.
4. For the inbound TLS listener (`remote`), the client certificate must be the sender's: `verified(r.TLS, e.From)`.

A malformed or misdirected message gets `400`; an identity mismatch gets `403`; only then is it forwarded, and the upstream's status code returned. The destination is always the configured one: nothing in the message can choose where it goes.

### Step 3: Clients, TLS and servers

Append the plumbing:

<!-- append: delivery/cmd/peer-bridge/main.go -->
~~~go
func client(transport *http.Transport) *http.Client {
	return &http.Client{Transport: transport, Timeout: 150 * time.Millisecond,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

func tlsConfigs(ca, cert, key string) (*tls.Config, *tls.Config, error) {
	raw, err := os.ReadFile(ca)
	if err != nil {
		return nil, nil, err
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM(raw) {
		return nil, nil, fmt.Errorf("no peer CA certificate")
	}
	leaf, err := tls.LoadX509KeyPair(cert, key)
	if err != nil {
		return nil, nil, err
	}
	cfg := &tls.Config{MinVersion: tls.VersionTLS13, Certificates: []tls.Certificate{leaf}}
	server, caller := cfg.Clone(), cfg.Clone()
	server.ClientAuth, server.ClientCAs = tls.RequireAndVerifyClientCert, roots
	caller.RootCAs = roots
	return server, caller, nil
}

func server(h http.Handler) *http.Server {
	return &http.Server{Handler: h, ReadTimeout: time.Second, WriteTimeout: time.Second, IdleTimeout: 5 * time.Second}
}
~~~

- `client` makes an HTTP client with a 150 ms timeout (Raft messages are small and frequent; a slow hop should fail fast, and Raft retries) that never follows redirects.
- `tlsConfigs` loads the peer CA and this Pod's certificate and key, and builds two TLS 1.3 configurations from them:
  - the **server** side **requires** a client certificate signed by the peer CA (`RequireAndVerifyClientCert`);
  - the **caller** side trusts only the peer CA for the servers it connects to, and checks each server's certificate against the DNS name it dialled, as every TLS client does.
- `server` gives each listener short read, write and idle timeouts.

### Step 4: Unix sockets, safely

Append:

<!-- append: delivery/cmd/peer-bridge/main.go -->
~~~go
func listenUnix(path string, h http.Handler) error {
	// The Pod entrypoint owns this private directory and the socket path.
	if info, err := os.Lstat(path); err == nil {
		if info.Mode()&os.ModeSocket == 0 {
			return fmt.Errorf("%s is not a socket", path)
		}
		conn, err := net.DialTimeout("unix", path, 100*time.Millisecond)
		if err == nil {
			conn.Close()
			return fmt.Errorf("%s already has a listener", path)
		}
		if err := os.Remove(path); err != nil {
			return err
		}
	}
	l, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	go func() {
		if err := server(h).Serve(l); err != nil {
			log.Fatal(err)
		}
	}()
	return nil
}
~~~

`listenUnix` serves a handler on a socket path. After a container restart, an old socket file may still be there. It removes it only if it really is a socket and nothing is listening on it any more. Anything else (a regular file, or a live listener) is an error: it never deletes something it doesn't own, and never steals a socket another process is serving.

### Step 5: Wire one Pod's bridge

Append `main`:

<!-- append: delivery/cmd/peer-bridge/main.go -->
~~~go
func main() {
	id := flag.Int("id", 0, "fixed peer ID")
	dir := flag.String("dir", "", "private socket directory")
	routes := flag.String("routes", "", "comma-separated peer DNS names, in order")
	ca := flag.String("ca", "", "peer CA")
	cert := flag.String("cert", "", "peer leaf")
	key := flag.String("key", "", "peer key")
	addr := flag.String("listen", ":9443", "peer TLS listener")
	flag.Parse()
	dns := strings.Split(*routes, ",")
	if *id < 1 || *id > 3 || len(dns) != 3 || *dir == "" {
		log.Fatal("invalid peer configuration")
	}
	serverTLS, clientTLS, err := tlsConfigs(*ca, *cert, *key)
	if err != nil {
		log.Fatal(err)
	}
	local := client(&http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, "unix", filepath.Join(*dir, "local.sock"))
	}})
	caller := client(&http.Transport{TLSClientConfig: clientTLS, MaxIdleConnsPerHost: 2})
	for offset, host := range dns {
		dst := offset + 1
		if dst == *id {
			continue
		}
		endpoint := "https://" + net.JoinHostPort(host, "9443") + "/raft"
		if err := listenUnix(filepath.Join(*dir, fmt.Sprintf("to-%d.sock", dst)), relay(caller, endpoint, *id, dst, false)); err != nil {
			log.Fatal(err)
		}
	}
	l, err := tls.Listen("tcp", *addr, serverTLS)
	if err != nil {
		log.Fatal(err)
	}
	defer l.Close()
	log.Fatal(server(relay(local, "http://local/raft", 0, *id, true)).Serve(l))
}
~~~

- Flags give the voter ID, the private socket directory, the three peers' DNS names in ID order, and the certificate files. Anything inconsistent stops it at start-up.
- `local` is an HTTP client whose "network" is `local.sock`: the inbound path into this Pod's `metad`.
- `caller` is the TLS client for other Pods.
- For each **other** peer, it listens on `to-N.sock` and relays what `metad` writes there to `https://<peer's DNS name>:9443/raft`, as this Pod's own ID.
- Finally, the TLS listener on `:9443` relays verified messages for this voter into `local.sock`.

### Step 6: Test the checks

Create `delivery/cmd/peer-bridge/main_test.go`:

<!-- file: delivery/cmd/peer-bridge/main_test.go -->
~~~go
package main

import (
	"crypto/tls"
	"crypto/x509"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

type fakeTransport func(*http.Request) (*http.Response, error)

func (f fakeTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestVerifiedIdentityAndTarget(t *testing.T) {
	n := 0
	up := &http.Client{Transport: fakeTransport(func(*http.Request) (*http.Response, error) {
		n++
		return &http.Response{StatusCode: 204, Body: io.NopCloser(strings.NewReader(""))}, nil
	})}
	h := relay(up, "http://local", 0, 2, true)
	for _, c := range []struct {
		cert   string
		msg    string
		status int
	}{
		{"", `{"From":1,"To":2}`, 403},
		{identity(3), `{"From":1,"To":2}`, 403},
		{identity(1), `{"From":1,"To":3}`, 400},
		{identity(1), `{"From":1,"To":2}`, 204},
	} {
		req := httptest.NewRequest("POST", "/raft", strings.NewReader(c.msg))
		if c.cert != "" {
			uri, err := url.Parse(c.cert)
			if err != nil {
				t.Fatal(err)
			}
			req.TLS = &tls.ConnectionState{VerifiedChains: [][]*x509.Certificate{{{URIs: []*url.URL{uri}}}}}
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != c.status {
			t.Fatalf("got %d, want %d", w.Code, c.status)
		}
	}
	if n != 1 {
		t.Fatal("non-member traffic reached local socket", n)
	}
	t.Log("only the verified sender and expected destination reached the local relay")
}
~~~

The test builds the inbound relay for receiver 2 and fakes the TLS state of each request. No certificate: `403`. Peer 3's certificate claiming to be peer 1: `403`. Peer 1's certificate, but addressed to peer 3: `400`. Peer 1, to peer 2: forwarded (`204` from the fake upstream). And the upstream must have been reached exactly **once**: no refused message got through.

~~~bash
(cd delivery && go test -race -count=1 -v ./cmd/peer-bridge)
~~~

<!-- run: (cd delivery && go test -race -count=1 -v ./cmd/peer-bridge) -->

~~~text
$ (cd delivery && go test -race -count=1 -v ./cmd/peer-bridge)
=== RUN   TestVerifiedIdentityAndTarget
    main_test.go:52: only the verified sender and expected destination reached the local relay
--- PASS: TestVerifiedIdentityAndTarget (0.00s)
PASS
ok  	switchyard/delivery/cmd/peer-bridge	1.019s
~~~

### Step 7: The voters' StatefulSet

Create `chart/templates/metadata.yaml`:

<!-- file: chart/templates/metadata.yaml -->
~~~yaml
{{- if .Values.metadata.enabled }}
apiVersion: v1
kind: Service
metadata: {name: metadata}
spec:
  clusterIP: None
  publishNotReadyAddresses: true
  selector: {app: metadata}
  ports: [{name: raft, port: 9443, targetPort: raft}]
---
apiVersion: apps/v1
kind: StatefulSet
metadata: {name: metadata}
spec:
  serviceName: metadata
  replicas: 3
  podManagementPolicy: Parallel
  selector: {matchLabels: {app: metadata}}
  template:
    metadata: {labels: {app: metadata}}
    spec:
      automountServiceAccountToken: false
      securityContext: {{- include "delivery.podSecurity" . | nindent 8 }}
      initContainers:
      - name: private-directory
        image: {{ .Values.image | quote }}
        imagePullPolicy: IfNotPresent
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/bin/sh, -ec, 'umask 077; mkdir -p /run/meta/private; chmod 700 /run/meta/private']
        volumeMounts: [{name: sockets, mountPath: /run/meta}]
      containers:
      - name: metad
        image: {{ .Values.image | quote }}
        imagePullPolicy: IfNotPresent
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/bin/sh, -ec]
        args:
        - |
          dir=/run/meta/private
          id=$((${HOSTNAME##*-} + 1))
          rm -f -- "$dir/local.sock"
          exec /app/metad -id "$id" -listen "$dir/local.sock" \
            -peers "$dir/to-1.sock,$dir/to-2.sock,$dir/to-3.sock" \
            -wal /data/raft.klog -writer /app/metad-wal
        volumeMounts:
        - {name: sockets, mountPath: /run/meta}
        - {name: wal, mountPath: /data}
        resources:
          requests: {cpu: 15m, memory: 24Mi}
          limits: {memory: 128Mi}
      - name: peer-bridge
        image: {{ .Values.image | quote }}
        imagePullPolicy: IfNotPresent
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/bin/sh, -ec]
        args:
        - |
          i=${HOSTNAME##*-}
          domain=metadata.{{ .Release.Namespace }}.svc.{{ .Values.metadata.domain }}
          exec /app/peer-bridge -id "$((i + 1))" -dir /run/meta/private \
            -routes "metadata-0.$domain,metadata-1.$domain,metadata-2.$domain" \
            -ca /peer/ca.crt -cert "/peer/$i.crt" -key "/peer/$i.key"
        ports: [{name: raft, containerPort: 9443}]
        readinessProbe:
          tcpSocket: {port: raft}
          periodSeconds: 2
        volumeMounts:
        - {name: sockets, mountPath: /run/meta}
        - {name: peers, mountPath: /peer, readOnly: true}
        resources:
          requests: {cpu: 10m, memory: 16Mi}
          limits: {memory: 96Mi}
      - name: gateway
        image: {{ .Values.image | quote }}
        imagePullPolicy: IfNotPresent
        securityContext: {{- include "delivery.security" . | nindent 10 }}
        command: [/bin/sh, -ec]
        args:
        - |
          umask 077
          dir=/run/meta/private
          cp /gateway/gateway.key "$dir/gateway.key"
          chmod 600 "$dir/gateway.key"
          exec /app/ship-gateway -listen :8443 -upstream "$dir/local.sock" \
            -ca /gateway/ca.crt -cert /gateway/gateway.crt -key "$dir/gateway.key"
        ports: [{name: https, containerPort: 8443}]
        readinessProbe:
          tcpSocket: {port: https}
          periodSeconds: 2
        volumeMounts:
        - {name: sockets, mountPath: /run/meta}
        - {name: gateway, mountPath: /gateway, readOnly: true}
        resources:
          requests: {cpu: 10m, memory: 16Mi}
          limits: {memory: 96Mi}
      volumes:
      - {name: sockets, emptyDir: {}}
      - name: peers
        secret: {secretName: {{ .Values.metadata.peerSecret }}, defaultMode: 288}
      - name: gateway
        secret: {secretName: {{ .Values.metadata.gatewaySecret }}, defaultMode: 288}
  volumeClaimTemplates:
  - metadata: {name: wal}
    spec:
      accessModes: [ReadWriteOnce]
      resources:
        requests: {storage: 128Mi}
---
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata: {name: metadata}
spec:
  minAvailable: 2
  selector: {matchLabels: {app: metadata}}
{{- end }}
~~~

**The `metadata` Service** is headless (`clusterIP: None`): no virtual IP, and DNS returns each Pod's own address under its own name. `publishNotReadyAddresses: true` publishes those names even before the Pods are ready. Voters must find each other *to* elect a leader, so their names can't wait for readiness.

**The StatefulSet:**

- `replicas: 3` and `podManagementPolicy: Parallel`: start all three at once. The default, `OrderedReady`, starts `metadata-0`, waits for it to be ready, then the next. For a quorum system that's a trap if readiness ever means "has a leader": the first Pod can't have one until a majority runs, and the majority never starts. (Here readiness only checks that the bridge's port is open, but `Parallel` keeps it safe if someone tightens the probe later.)
- An **init container** runs first, alone, and creates `/run/meta/private` with mode 700, readable only by user 65532. All three main containers mount the same `emptyDir` volume, a scratch directory that lives as long as the Pod, at `/run/meta`.
- **`metad`** works out its voter ID from its hostname: `${HOSTNAME##*-}` strips everything up to the last `-`, leaving the ordinal, and adding 1 gives 1–3. It removes a stale `local.sock`, then runs Core 07's `metad` exactly as before: listen on `local.sock`, send to `to-1.sock`…`to-3.sock`, log to `/data/raft.klog` through the Rust writer.
- **`peer-bridge`** uses the same ordinal for its ID and for which certificate to load (`/peer/1.crt` for `metadata-1`), and gets the three peers' DNS names. Its readiness probe checks only that port 9443 accepts connections.
- **`gateway`** is Core 08's client gateway, on `:8443`, sending to `local.sock`, with the gateway CA and certificate. It copies its key into the private directory first, because the gateway checks that its key file isn't readable by others, and a Secret mount's files are read-only.
- The Secrets are mounted read-only with `defaultMode: 288`: octal 0440, readable by owner and group only.
- `volumeClaimTemplates` gives each voter a 128 MiB claim, `wal-metadata-0` to `-2`, mounted at `/data`.

**The PodDisruptionBudget** says at least 2 voters must stay available during *voluntary* disruptions, such as a node being drained for maintenance: Kubernetes won't evict a second voter while one is already down. It can't stop crashes; it stops the cluster's own tools from removing your quorum.

~~~bash
helm lint chart --set metadata.enabled=true
~~~

<!-- run: helm lint chart --set metadata.enabled=true -->

~~~text
$ helm lint chart --set metadata.enabled=true
==> Linting chart
[INFO] Chart.yaml: icon is recommended

1 chart(s) linted, 0 chart(s) failed
~~~

### Step 8: Start the voters

Build the `metadata` stage, which adds `metad`, `metad-wal`, the gateway and the bridge to the image (the Rust build takes a few minutes the first time), then upgrade:

~~~bash
bash ops/build-image.sh switchyard-delivery:metadata metadata
kind load docker-image --name blueprint-delivery switchyard-delivery:metadata
helm upgrade --install delivery chart -n delivery-steps --set image=switchyard-delivery:metadata \
  --set database.enabled=true --set metadata.enabled=true
kubectl -n delivery-steps rollout status statefulset/metadata --timeout=180s
kubectl -n delivery-steps get pods -l app=metadata
kubectl -n delivery-steps get pvc
kubectl -n delivery-steps get endpointslice -l kubernetes.io/service-name=metadata \
  -o jsonpath="{range .items[*].endpoints[*]}{.hostname} {.addresses[0]}{\"\n\"}{end}"
~~~

~~~text
$ kind load docker-image --name blueprint-delivery switchyard-delivery:metadata
Image: "switchyard-delivery:metadata" with ID "sha256:b99b35db9183da3f673def5180773d2185d9a73dc52e260c00968a4b9a32e1a2" not yet present on node "blueprint-delivery-control-plane", loading...
$ helm upgrade --install delivery chart -n delivery-steps --set image=switchyard-delivery:metadata --set database.enabled=true --set metadata.enabled=true | grep -E "STATUS|REVISION"
STATUS: deployed
REVISION: 7
$ kubectl -n delivery-steps rollout status statefulset/metadata --timeout=180s
Waiting for 3 pods to be ready...
Waiting for 2 pods to be ready...
Waiting for 1 pods to be ready...
partitioned roll out complete: 3 new pods have been updated...
$ kubectl -n delivery-steps get pods -l app=metadata
NAME         READY   STATUS    RESTARTS   AGE
metadata-0   3/3     Running   0          7s
metadata-1   3/3     Running   0          7s
metadata-2   3/3     Running   0          7s
$ kubectl -n delivery-steps get pvc
NAME              STATUS   VOLUME                                     CAPACITY   ACCESS MODES   STORAGECLASS   VOLUMEATTRIBUTESCLASS   AGE
data-postgres-0   Bound    pvc-0c69e31a-3aba-466d-b67c-b51d35a39930   512Mi      RWO            standard       <unset>                 8m41s
wal-metadata-0    Bound    pvc-0c64f2a3-b10e-499f-8a08-1a15548067e4   128Mi      RWO            standard       <unset>                 8s
wal-metadata-1    Bound    pvc-49967484-d83c-44f6-a313-1b7df62863bf   128Mi      RWO            standard       <unset>                 8s
wal-metadata-2    Bound    pvc-e392aea6-93ee-46a6-9c46-666559baf5b9   128Mi      RWO            standard       <unset>                 8s
$ kubectl -n delivery-steps get endpointslice -l kubernetes.io/service-name=metadata -o jsonpath="{range .items[*].endpoints[*]}{.hostname} {.addresses[0]}{\"\\n\"}{end}"
metadata-0 10.244.0.127
metadata-1 10.244.0.128
metadata-2 10.244.0.129
~~~

All three voters started together (`Parallel`), each with three containers ready, each with its own claim next to PostgreSQL's. The EndpointSlice records each Pod's **hostname**, which is what makes `metadata-1.metadata…` resolve to that one Pod.

Find the leader in the `metad` logs:

~~~bash
for i in 0 1 2; do echo "--- metadata-$i"; kubectl -n delivery-steps logs metadata-$i -c metad; done
~~~

~~~text
$ for i in 0 1 2; do echo "--- metadata-$i"; kubectl -n delivery-steps logs metadata-$i -c metad; done
--- metadata-0
recovered peer=1 bytes=0
listening peer=1
applied peer=1 index=1 term=1 digest=52062ba771ca0f80b9f2898313e9471466cb60fcf6cebbca1b7f8f23d962d28e
--- metadata-1
recovered peer=2 bytes=0
listening peer=2
elected peer=2 term=1
applied peer=2 index=1 term=1 digest=52062ba771ca0f80b9f2898313e9471466cb60fcf6cebbca1b7f8f23d962d28e
--- metadata-2
recovered peer=3 bytes=0
listening peer=3
applied peer=3 index=1 term=1 digest=52062ba771ca0f80b9f2898313e9471466cb60fcf6cebbca1b7f8f23d962d28e
~~~

Each voter recovered its (empty) log, and voter 2, `metadata-1`, won the first election, in term 1. Then every voter applied entry 1, the new leader's first entry, with the same digest. Your leader may be a different voter (in other runs of this lab, voter 3 won); it's whichever line says `elected`. (`bytes=0` counts torn bytes removed from the end of the log during recovery: none.)

### Step 9: Write and read through the gateway

The gateway speaks Core 08's API: `POST /command` with a JSON command, over TLS with a client certificate from lesson 03's gateway CA. `writer` may `put`; `reader` may only `get`. Forward each voter's gateway port to your machine, then send the same write to all three:

~~~bash
G=.lab/step-secrets/gateway
for i in 0 1 2; do kubectl -n delivery-steps port-forward pod/metadata-$i 1844$i:8443 >/dev/null & done
for i in 0 1 2; do printf 'metadata-%s: ' $i; curl -s -w ' → %{http_code}\n' --cacert $G/ca.crt \
  --cert $G/writer.crt --key $G/writer.key https://127.0.0.1:1844$i/command \
  -d '{"Op":"put","Key":"release","Value":"lesson-04"}'; done
~~~

~~~text
$ for i in 0 1 2; do kubectl -n delivery-steps port-forward pod/metadata-$i 1844$i:8443 >/dev/null & done
$ for i in 0 1 2; do printf 'metadata-%s: ' $i; curl -s -w ' → %{http_code}\n' --cacert .lab/step-secrets/gateway/ca.crt --cert .lab/step-secrets/gateway/writer.crt --key .lab/step-secrets/gateway/writer.key https://127.0.0.1:1844$i/command -d '{"Op":"put","Key":"release","Value":"lesson-04"}'; done
metadata-0: upstream unavailable
 → 503
metadata-1: {"found":true,"value":"lesson-04"}
 → 200
metadata-2: upstream unavailable
 → 503
$ for i in 0 1 2; do printf 'metadata-%s: ' $i; curl -s -w ' → %{http_code}\n' --cacert .lab/step-secrets/gateway/ca.crt --cert .lab/step-secrets/gateway/reader.crt --key .lab/step-secrets/gateway/reader.key https://127.0.0.1:1844$i/command -d '{"Op":"get","Key":"release"}'; done
metadata-0: upstream unavailable
 → 503
metadata-1: {"found":true,"value":"lesson-04"}
 → 200
metadata-2: upstream unavailable
 → 503
$ curl -s -w ' → %{http_code}\n' --cacert .lab/step-secrets/gateway/ca.crt --cert .lab/step-secrets/gateway/reader.crt --key .lab/step-secrets/gateway/reader.key https://127.0.0.1:18440/command -d '{"Op":"put","Key":"release","Value":"lesson-04"}'
command forbidden
 → 403
~~~

- Only the **leader** committed the write. A follower's `metad` refuses client commands and replies with the leader's ID; the gateway turns any refusal from `metad` into `503 upstream unavailable`. That's Core 07 and 08's behaviour, unchanged: clients must find the leader.
- The commit itself needed a majority: the leader's message crossed the bridges to at least one follower, and its acknowledgement came back, over TLS between Pods.
- Reads work the same way, through the leader.
- The `reader` certificate is refused a `put` with `403`: Core 08's authorization, also unchanged.
- The gateway's own certificate names `127.0.0.1`, which is why these `https://127.0.0.1` URLs verify.

Stop the port-forwards: `kill %1 %2 %3`.

### Step 10: Replace a voter

Pick a follower: here `metadata-2` (voter 3), since the leader was `metadata-1`. Use your own leader's and follower's names. Record the follower's claim and Pod unique IDs and its log's size, replace the Pod, and compare:

~~~bash
kubectl -n delivery-steps logs metadata-1 -c metad | tail -3
kubectl -n delivery-steps get pvc wal-metadata-2 -o jsonpath="{.metadata.uid}{\"\n\"}"
kubectl -n delivery-steps get pod metadata-2 -o jsonpath="{.metadata.uid}{\"\n\"}"
kubectl -n delivery-steps exec metadata-2 -c metad -- ls -l /data/raft.klog
kubectl -n delivery-steps delete pod metadata-2
kubectl -n delivery-steps wait --for=condition=Ready pod/metadata-2 --timeout=120s
kubectl -n delivery-steps get pod metadata-2 -o jsonpath="{.metadata.uid}{\"\n\"}"
kubectl -n delivery-steps get pvc wal-metadata-2 -o jsonpath="{.metadata.uid}{\"\n\"}"
kubectl -n delivery-steps exec metadata-2 -c metad -- ls -l /data/raft.klog
kubectl -n delivery-steps logs metadata-2 -c metad
~~~

~~~text
$ kubectl -n delivery-steps logs metadata-1 -c metad | tail -3
applied peer=2 index=1 term=1 digest=52062ba771ca0f80b9f2898313e9471466cb60fcf6cebbca1b7f8f23d962d28e
applied peer=2 index=2 term=1 digest=439543cfe594c9108544d12d30d48de1223665baa621072eb2aabdad5a9f0151
applied peer=2 index=3 term=1 digest=a5dca5788fb3aff3e46a77348d940d3e50677fc0c578f5358f7ac214188165a5
$ kubectl -n delivery-steps get pvc wal-metadata-2 -o jsonpath="{.metadata.uid}{\"\\n\"}"
e392aea6-93ee-46a6-9c46-666559baf5b9
$ kubectl -n delivery-steps get pod metadata-2 -o jsonpath="{.metadata.uid}{\"\\n\"}"
a1158486-b93b-40f6-93d3-25246bf8c6f5
$ kubectl -n delivery-steps exec metadata-2 -c metad -- ls -l /data/raft.klog
-rw-r--r-- 1 65532 65532 377 Dec  1 23:04 /data/raft.klog
$ kubectl -n delivery-steps delete pod metadata-2
pod "metadata-2" deleted from delivery-steps namespace
$ kubectl -n delivery-steps wait --for=condition=Ready pod/metadata-2 --timeout=120s
pod/metadata-2 condition met
$ kubectl -n delivery-steps get pod metadata-2 -o jsonpath="{.metadata.uid}{\"\\n\"}"
c1d1232f-efd9-4c42-8fce-3498d4e7ec54
$ kubectl -n delivery-steps get pvc wal-metadata-2 -o jsonpath="{.metadata.uid}{\"\\n\"}"
e392aea6-93ee-46a6-9c46-666559baf5b9
$ kubectl -n delivery-steps exec metadata-2 -c metad -- ls -l /data/raft.klog
-rw-r--r-- 1 65532 65532 377 Dec  1 23:04 /data/raft.klog
$ kubectl -n delivery-steps logs metadata-2 -c metad
recovered peer=3 bytes=0
listening peer=3
applied peer=3 index=1 term=1 digest=52062ba771ca0f80b9f2898313e9471466cb60fcf6cebbca1b7f8f23d962d28e
applied peer=3 index=2 term=1 digest=439543cfe594c9108544d12d30d48de1223665baa621072eb2aabdad5a9f0151
applied peer=3 index=3 term=1 digest=a5dca5788fb3aff3e46a77348d940d3e50677fc0c578f5358f7ac214188165a5
~~~

- The leader had applied three log entries, your `put` among them, each logged with a digest of the state after it.
- The **Pod** UID changed: a new Pod. The **claim** UID didn't: the same claim, and on it the same 377-byte log.
- The new voter recovered that log, then applied entries 1–3 with **the same digests** as the leader. Its state is byte-for-byte what it had before. It came back as voter 3, with voter 3's log, which is exactly what Raft requires.

Now replace the leader, and ask everyone for the value:

~~~bash
kubectl -n delivery-steps delete pod metadata-1
kubectl -n delivery-steps wait --for=condition=Ready pod/metadata-1 --timeout=120s
for i in 0 1 2; do kubectl -n delivery-steps logs metadata-$i -c metad | grep elected | tail -1 | sed "s/^/metadata-$i: /"; done
for i in 0 1 2; do kubectl -n delivery-steps port-forward pod/metadata-$i 1844$i:8443 >/dev/null & done
for i in 0 1 2; do printf 'metadata-%s: ' $i; curl -s -w ' → %{http_code}\n' --cacert $G/ca.crt \
  --cert $G/reader.crt --key $G/reader.key https://127.0.0.1:1844$i/command -d '{"Op":"get","Key":"release"}'; done
kill %1 %2 %3
~~~

~~~text
$ kubectl -n delivery-steps delete pod metadata-1
pod "metadata-1" deleted from delivery-steps namespace
$ kubectl -n delivery-steps wait --for=condition=Ready pod/metadata-1 --timeout=120s
pod/metadata-1 condition met
$ for i in 0 1 2; do kubectl -n delivery-steps logs metadata-$i -c metad | grep elected | tail -1 | sed "s/^/metadata-$i: /"; done
metadata-0: elected peer=1 term=2
$ for i in 0 1 2; do kubectl -n delivery-steps port-forward pod/metadata-$i 1844$i:8443 >/dev/null & done
$ for i in 0 1 2; do printf 'metadata-%s: ' $i; curl -s -w ' → %{http_code}\n' --cacert .lab/step-secrets/gateway/ca.crt --cert .lab/step-secrets/gateway/reader.crt --key .lab/step-secrets/gateway/reader.key https://127.0.0.1:1844$i/command -d '{"Op":"get","Key":"release"}'; done
metadata-0: {"found":true,"value":"lesson-04"}
 → 200
metadata-1: upstream unavailable
 → 503
metadata-2: upstream unavailable
 → 503
~~~

With the leader gone, the remaining two voters were still a majority: voter 1 won the election in **term 2**, and the value written in term 1 is there. The old leader came back as a follower, with its own claim.

## Break it

Try to get a message past a bridge that shouldn't pass. Forward `metadata-1`'s Raft port (voter 2), and present **voter 1's** peer certificate. `--resolve` makes `curl` connect to the forwarded port while checking the server's certificate against its real DNS name:

~~~bash
P=.lab/step-secrets/peers
host=metadata-1.metadata.delivery-steps.svc.cluster.local
kubectl -n delivery-steps port-forward pod/metadata-1 19443:9443 >/dev/null &
# 1. voter 1's certificate, claiming to be voter 3
curl -s -o /dev/null -w '%{http_code}\n' --resolve $host:19443:127.0.0.1 --cacert $P/ca.crt \
  --cert $P/0.crt --key $P/0.key https://$host:19443/raft -d '{"From":3,"To":2}'
# 2. voter 1, but addressed to voter 3
curl -s -o /dev/null -w '%{http_code}\n' --resolve $host:19443:127.0.0.1 --cacert $P/ca.crt \
  --cert $P/0.crt --key $P/0.key https://$host:19443/raft -d '{"From":1,"To":3}'
# 3. connecting by address instead of the voter's name
curl -sS -o /dev/null --cacert $P/ca.crt --cert $P/0.crt --key $P/0.key \
  https://127.0.0.1:19443/raft -d '{"From":1,"To":2}'
# 4. a gateway client certificate instead of a peer certificate
curl -sS -o /dev/null --resolve $host:19443:127.0.0.1 --cacert $P/ca.crt \
  --cert $G/writer.crt --key $G/writer.key https://$host:19443/raft -d '{"From":1,"To":2}'
kill %1
~~~

~~~text
$ kubectl -n delivery-steps port-forward pod/metadata-1 19443:9443 >/dev/null &
$ curl -s -o /dev/null -w '%{http_code}\n' --resolve metadata-1.metadata.delivery-steps.svc.cluster.local:19443:127.0.0.1 --cacert .lab/step-secrets/peers/ca.crt --cert .lab/step-secrets/peers/0.crt --key .lab/step-secrets/peers/0.key https://metadata-1.metadata.delivery-steps.svc.cluster.local:19443/raft -d '{"From":3,"To":2}'
403
$ curl -s -o /dev/null -w '%{http_code}\n' --resolve metadata-1.metadata.delivery-steps.svc.cluster.local:19443:127.0.0.1 --cacert .lab/step-secrets/peers/ca.crt --cert .lab/step-secrets/peers/0.crt --key .lab/step-secrets/peers/0.key https://metadata-1.metadata.delivery-steps.svc.cluster.local:19443/raft -d '{"From":1,"To":3}'
400
$ curl -sS -o /dev/null --cacert .lab/step-secrets/peers/ca.crt --cert .lab/step-secrets/peers/0.crt --key .lab/step-secrets/peers/0.key https://127.0.0.1:19443/raft -d '{"From":1,"To":2}'
curl: (60) SSL: no alternative certificate subject name matches target host name '127.0.0.1'
More details here: https://curl.se/docs/sslcerts.html

curl failed to verify the legitimacy of the server and therefore could not
establish a secure connection to it. To learn more about this situation and
how to fix it, please visit the web page mentioned above.
$ curl -sS -o /dev/null --resolve metadata-1.metadata.delivery-steps.svc.cluster.local:19443:127.0.0.1 --cacert .lab/step-secrets/peers/ca.crt --cert .lab/step-secrets/gateway/writer.crt --key .lab/step-secrets/gateway/writer.key https://metadata-1.metadata.delivery-steps.svc.cluster.local:19443/raft -d '{"From":1,"To":2}'
curl: (56) OpenSSL SSL_read: OpenSSL/3.0.13: error:0A000418:SSL routines::tlsv1 alert unknown ca, errno 0
~~~

Four attempts, four refusals, each at a different layer:

1. **`403`**: a valid peer certificate, but its signed identity (voter 1) doesn't match the claimed sender (voter 3). Without this check, any voter could vote in another's name.
2. **`400`**: the message isn't for this voter.
3. **TLS failed on the client side**: the server's certificate names `metadata-1.metadata.…`, not `127.0.0.1`. A bridge dialling the wrong address would refuse to talk, so traffic meant for voter 2 can't be redirected to an impostor.
4. **TLS failed on the server side**: `unknown ca`. A gateway client certificate isn't signed by the peer CA, so it never reaches the handler. The two trust domains really are separate.

(Run attempt 3 before attempt 4: after the TLS alert in attempt 4, `kubectl port-forward` sometimes stops, and you'd need to start it again.)

One limit worth knowing: all three peer certificates and keys are in one Secret, mounted into every voter. Any voter Pod *could* read the others' keys. The lab treats the three voters as one trust group; isolating them from each other would need each Pod to receive only its own key.

## Check it

1. Why does `metadata-1` always come back as voter 2 with the same log?
2. Why does the metadata Service publish addresses that aren't ready yet?
3. What would go wrong if the StatefulSet used `OrderedReady` and readiness meant "a leader is known"?
4. A Pod in another namespace sends `{"From":1,"To":2}` to `metadata-1:9443`. What stops it?
5. Why do followers answer `503` to client writes, and is that a bug?
6. What does the PodDisruptionBudget protect against, and what doesn't it?

<details>
<summary>Answers</summary>

1. The StatefulSet gives the replacement the same name, `metadata-1`. The voter ID, the certificate file and the claim (`wal-metadata-1`) are all derived from that name's ordinal, and the claim still holds the log.
2. Voters must reach each other to elect a leader. If DNS waited for readiness, and readiness ever depended on having a leader, nobody could be found and no leader could be elected.
3. `metadata-0` would start alone and wait to become ready; it can't learn of a leader without a majority; the controller won't start `metadata-1` until `metadata-0` is ready. Nothing ever progresses.
4. The bridge's TLS listener requires a client certificate signed by the peer CA, so the connection fails at the handshake. Even with a peer certificate, the signed identity must match `From`.
5. Core 07's `metad` accepts client commands only on the leader; a follower replies with the leader's ID, and the gateway in its Pod answers `503`. It's by design: a client should try the voters until one accepts, as the gate does.
6. It stops voluntary evictions (a node drain, a cluster upgrade) from taking down a second voter while one is already unavailable, which would lose quorum. It doesn't prevent crashes, node failures or someone deleting Pods directly.

</details>

This proves the metadata voters keep their identity and their log through replacement, elect across Pods, and accept Raft traffic only from verified members. It doesn't prove anything about **releasing a new version**: so far each upgrade replaced the old version everywhere at once. That's lesson 05.

## If it goes wrong

| Symptom | Cause | Fix |
|---|---|---|
| Voter Pods `CreateContainerConfigError` or `FailedMount` for `switchyard-peers` | Lesson 03's secrets script wasn't run in this namespace | Run it (it makes all three Secrets) |
| `peer-bridge` exits with `invalid peer configuration` | A wrong `-routes` list or ID | Check the template: three names, ordinal + 1 as the ID |
| No `elected` line after a minute | Bridges can't reach each other | `kubectl -n delivery-steps logs metadata-0 -c peer-bridge`; check the `metadata.domain` value matches your cluster's DNS domain |
| Every gateway answers `503` | No leader yet, or the client is using the wrong certificate | Wait for `elected`; use `writer` for `put`, `reader` or `writer` for `get` |
| `curl: (60) … no alternative certificate subject name` against `127.0.0.1:844x` | Using a peer port, or the peer CA, for the gateway | The gateway is port 8443 with the gateway CA |
| `cargo` fails with `no matching package` during the image build | Core 07's Rust dependencies aren't in Cargo's cache | Run `cargo fetch --manifest-path core/klog/Cargo.toml` once with network access |

Read more: Kubernetes documentation, [StatefulSets](https://kubernetes.io/docs/concepts/workloads/controllers/statefulset/), "Stable Network ID" and "Pod Management Policies"; and [Specifying a Disruption Budget](https://kubernetes.io/docs/tasks/run-application/configure-pdb/).
